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
import { MAX_SNAPSHOT_AGE_MS, type PageSnapshot, type PageSnapshotStore } from "./page-snapshot-store";
import { pageLockName, webLocks, whenActivated } from "./page-liveness";

export const PAGE_CRASH = "PageCrash";
export const PAGE_CRASH_MESSAGE = "The page stopped while visible";

export interface CrashReporterDeps {
  appId: string;
  config: ConfigManager;
  idGenerator: IdGenerator;
  store: PageSnapshotStore;
  /** For tests: sends a batch. */
  sendBatch?: BatchSender;
}

// Reports pages of this app that died while the user was looking at them, on
// the next page load. Each snapshot is a page that was alive when recorded
// (see page-life-recorder.ts). For each one, the reporter tries to take that
// page's Web Lock without waiting:
//
// - It can't: the page is still running (another tab, a hung page, a popup's
//   opener). Left alone.
// - It can, and the snapshot is gone by then: the page left normally.
// - It can, and the page was visible: the page died with the user looking.
//   One `PageCrash` is sent, and the snapshot deleted once the collector
//   accepts it. Holding the lock while sending is also what stops a second tab
//   from sending the same crash.
// - It can, and the page was hidden, or last seen over 7 days ago: a
//   background tab the browser froze or discarded, or a crash nobody is
//   looking for any more. Deleted, not reported.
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
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: CrashReporterDeps) {
    this.deps = deps;
  }

  start(): void {
    // A prerendered page reports once it's shown, like everything it sends.
    this.cancelActivation = whenActivated(() => {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.run().catch(handleError);
      }, 0);
    });
  }

  stop(): void {
    this.stopped = true;
    this.cancelActivation?.();
    this.cancelActivation = null;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  async run(): Promise<void> {
    const locks = webLocks();
    if (!locks) return;
    for (const snapshot of this.deps.store.list()) {
      if (this.stopped) return;
      try {
        await locks.request(
          pageLockName(this.deps.appId, snapshot.pageId),
          { ifAvailable: true },
          (lock) => (lock ? this.settle(snapshot.pageId) : undefined)
        );
      } catch (error) {
        handleError(error);
      }
    }
  }

  // Holding the dead page's lock: read its snapshot again, since it may have
  // left normally in the meantime, and report it or let it go.
  private async settle(pageId: string): Promise<void> {
    const snapshot = this.deps.store.read(pageId);
    if (!snapshot || this.stopped) return;
    if (!snapshot.visible || Date.now() - snapshot.lastSeenAt > MAX_SNAPSHOT_AGE_MS) {
      this.deps.store.remove(pageId);
      return;
    }
    if (await this.report(snapshot)) this.deps.store.remove(pageId);
  }

  /** @returns whether the snapshot is done with: sent, or dropped on purpose. */
  private async report(snapshot: PageSnapshot): Promise<boolean> {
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
      attributes: this.attributes(snapshot),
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

  private attributes(snapshot: PageSnapshot): ErrorEventAttributes {
    return {
      error_type: PAGE_CRASH,
      error_message: PAGE_CRASH_MESSAGE,
      error_stacktrace: [],
      error_fingerprint: PAGE_CRASH,
      error_handled: false,
      error_metadata: {
        fatal: true,
        detector: "next-load",
        // The same on every retry, so a duplicate can be recognised.
        crash_report_id: snapshot.pageId,
      },
    };
  }
}
