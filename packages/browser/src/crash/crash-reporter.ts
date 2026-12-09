import type { ConfigManager } from "@groundcover/rum-core/config/config-manager";
import type { IdGenerator } from "@groundcover/rum-core/common/id-generator";
import { EventEnricher } from "@groundcover/rum-core/events/event-enricher";
import { applyHooksOutsidePool, sendConfirmed } from "@groundcover/rum-core/events/out-of-pool";
import { isIgnoredError } from "@groundcover/rum-core/events/errors/ignore-errors";
import type { BatchSender } from "@groundcover/rum-core/transporter/transporter";
import { handleError } from "@groundcover/rum-core/common/error-handler";
import { msToNs } from "@groundcover/rum-core/common/global";
import type { BaseEvent, ErrorEventAttributes } from "@groundcover/rum-core/events/types";
import { createWebBatchSender } from "../platform/batch-sender";
import { MAX_SNAPSHOT_AGE_MS, type CrashProof, type PageSnapshot, type PageSnapshotStore } from "./page-snapshot-store";
import { pageLockName, reportLockName, webLocks, whenActivated } from "./page-liveness";

export const PAGE_CRASH = "PageCrash";
export const PAGE_CRASH_MESSAGE = "The page stopped while visible";

export interface CrashReporterDeps {
  appId: string;
  config: ConfigManager;
  idGenerator: IdGenerator;
  store: PageSnapshotStore;
  /** The page this tab held before this one, taken before this page noted its own. */
  previousPageId: string | null;
  /** How this page was reached (`navigate`, `reload`, `back_forward`, ...); undefined when the browser doesn't say. */
  navigationType: string | undefined;
  /** For tests: sends a batch. */
  sendBatch?: BatchSender;
}

// Reports pages of this app that crashed while the user was looking at them,
// on the next page load. Each snapshot is a page that was alive when recorded
// (see page-life-recorder.ts), and a page that holds its Web Lock is still
// running (another tab, a hung page, a popup's opener) and left alone. For a
// snapshot whose lock nobody holds:
//
// - Gone by the time it's read: the page left normally.
// - The page was hidden, or last seen over 7 days ago: a background tab the
//   browser froze or discarded, or a crash nobody is looking for any more.
//   Deleted, not reported.
// - A sibling page that was already recording when this one was last seen is
//   still running: the browser never stopped, so the page stopped alone. One
//   `PageCrash` is sent, and the snapshot deleted once the collector accepts
//   it; until then the snapshot keeps the proof, for the load that tries again.
// - This page is a reload in the dead page's tab: the tab outlived the page, so
//   the same. Reached any other way, the browser may have quit, and the
//   snapshot is deleted unsent, since no later page can prove more: a browser
//   brings back a session's tabs from their history (`back_forward`), and
//   Safari reloads a crashed tab that way too, so there only a sibling proves
//   a crash. A navigation proves nothing either: the tab may have been
//   restored onto a page that doesn't run the SDK, such as a login page.
// - Neither: the browser may have quit, been killed or lost power. Not
//   reported, and left for the page's own tab to settle, or to turn 7 days old.
//
// Without `locks.query` nothing shows which pages run, so only snapshots over
// 7 days old are deleted.
//
// Like React Native's crash drain, each crash goes in its own batch under the
// dead page's envelope (its session, its user), never this page's, with
// `options.errors.ignore`, `beforeSend` and `enrichEvent` applied (see core's
// out-of-pool.ts). It runs whether or not this session is sampled: the dead
// page's session was. It runs once the page is shown, after the app's init().
export class CrashReporter {
  private readonly deps: CrashReporterDeps;
  private stopped = false;
  private cancelActivation: (() => void) | null = null;

  constructor(deps: CrashReporterDeps) {
    this.deps = deps;
  }

  start(): void {
    // A prerendered page reports once it's shown, like everything it sends.
    this.cancelActivation = whenActivated(() => {
      setTimeout(() => {
        if (!this.stopped) this.run().catch(handleError);
      }, 0);
    });
  }

  stop(): void {
    this.stopped = true;
    this.cancelActivation?.();
    this.cancelActivation = null;
  }

  // Every page at once: a send that never settles holds up only its own page.
  async run(): Promise<void> {
    const locks = webLocks();
    if (!locks) return;
    const { appId, store } = this.deps;
    // The snapshots first, then the locks: a page holds its lock before it
    // writes its snapshot, so none read here can look dead while it's starting.
    const pageIds = store.pageIds();
    const held = await heldLocks(locks);
    if (this.stopped) return;
    if (!held) {
      for (const pageId of pageIds) {
        const snapshot = store.read(pageId);
        if (!snapshot || Date.now() - snapshot.lastSeenAt > MAX_SNAPSHOT_AGE_MS) store.remove(pageId);
      }
      return;
    }
    const running = (pageId: string) => held.has(pageLockName(appId, pageId));
    const siblingSince = Math.min(
      ...pageIds.filter(running).map((pageId) => store.read(pageId)?.startedAt ?? Number.POSITIVE_INFINITY)
    );
    await Promise.all(
      pageIds.filter((pageId) => !running(pageId)).map((pageId) => this.settle(locks, pageId, siblingSince).catch(handleError))
    );
  }

  // A page that stopped without leaving: report it, delete it, or leave it. One
  // that can't be read, was hidden, or is too old is deleted unsent.
  private async settle(locks: LockManager, pageId: string, siblingSince: number): Promise<void> {
    const snapshot = this.deps.store.read(pageId);
    if (!snapshot?.visible || Date.now() - snapshot.lastSeenAt > MAX_SNAPSHOT_AGE_MS) {
      this.deps.store.remove(pageId);
      return;
    }
    const proof = this.proof(snapshot, siblingSince);
    if (proof === "unknown") return;
    if (proof === "unprovable") {
      this.deps.store.remove(pageId);
      return;
    }
    // Two pages can both hold proof: the one with this lock sends.
    await locks.request(reportLockName(this.deps.appId, pageId), { ifAvailable: true }, async (lock) => {
      if (!lock || this.stopped) return;
      // Gone: another page sent it first.
      const current = this.deps.store.read(pageId);
      if (!current) return;
      // Kept with the snapshot: a load that sends it again may hold no proof itself.
      if (!current.proof) this.deps.store.write({ ...current, proof });
      if (await this.report(current, proof)) this.deps.store.remove(pageId);
    });
  }

  private proof(snapshot: PageSnapshot, siblingSince: number): CrashProof | "unprovable" | "unknown" {
    if (snapshot.proof === "same-tab" || snapshot.proof === "sibling") return snapshot.proof;
    // Last seen in the future: the clock went back since, so times from before
    // and after can't be compared.
    if (snapshot.lastSeenAt <= Date.now() && siblingSince < snapshot.lastSeenAt) return "sibling";
    if (snapshot.pageId !== this.deps.previousPageId) return "unknown";
    return this.deps.navigationType === "reload" ? "same-tab" : "unprovable";
  }

  /** @returns whether the snapshot is done with: sent, or dropped on purpose. */
  private async report(snapshot: PageSnapshot, proof: CrashProof): Promise<boolean> {
    const options = this.deps.config.getConfig()?.options;
    if (isIgnoredError({ type: PAGE_CRASH, message: PAGE_CRASH_MESSAGE }, options?.errors?.ignore)) return true;

    const enricher = new EventEnricher({
      enrichAttributes: () => (snapshot.view ? { location: snapshot.view } : {}),
      reservedAttributeKeys: ["location"],
      idGenerator: this.deps.idGenerator,
    });
    const built = enricher.enrich({
      type: "exception",
      // When the page was last seen alive, not now.
      timestamp: msToNs(snapshot.lastSeenAt),
      attributes: this.attributes(snapshot, proof),
    }) as BaseEvent;
    // Dropped by beforeSend: done with, and not tried again.
    const event = applyHooksOutsidePool(built, options as never, handleError);
    if (!event) return true;
    // One batch, under the dead page's envelope.
    return sendConfirmed({
      config: this.deps.config,
      sendBatch: this.deps.sendBatch ?? createWebBatchSender(),
      batch: { sessionAttributes: snapshot.session, events: [event] },
    });
  }

  private attributes(snapshot: PageSnapshot, proof: CrashProof): ErrorEventAttributes {
    return {
      error_type: PAGE_CRASH,
      error_message: PAGE_CRASH_MESSAGE,
      error_stacktrace: [],
      error_fingerprint: PAGE_CRASH,
      error_handled: false,
      error_metadata: {
        fatal: true,
        detector: "next-load",
        proof,
        // The same on every retry, so a duplicate can be recognised.
        crash_report_id: snapshot.pageId,
      },
    };
  }
}

/** The names of the locks held now; null when the browser can't say. */
async function heldLocks(locks: LockManager): Promise<Set<string> | null> {
  try {
    if (typeof locks.query !== "function") return null;
    return new Set(((await locks.query()).held ?? []).map((lock) => lock.name ?? ""));
  } catch {
    return null;
  }
}
