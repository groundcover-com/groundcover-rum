import type { ConfigManager } from "@groundcover/rum-core/config/config-manager";
import type { IdGenerator } from "@groundcover/rum-core/common/id-generator";
import { EventEnricher } from "@groundcover/rum-core/events/event-enricher";
import { isUsableEvent } from "@groundcover/rum-core/events/events-pool";
import { isIgnoredError } from "@groundcover/rum-core/events/errors/ignore-errors";
import { Transporter, type BatchSender } from "@groundcover/rum-core/transporter/transporter";
import { handleError } from "@groundcover/rum-core/common/error-handler";
import { msToNs } from "@groundcover/rum-core/common/global";
import type { BaseEvent, ErrorEventAttributes } from "@groundcover/rum-core/events/types";
import { createWebBatchSender } from "../platform/batch-sender";
import { MAX_SNAPSHOT_AGE_MS, type PageSnapshot, type PageSnapshotStore } from "./page-snapshot-store";
import { pageLockName, readTabPage, webLocks, whenActivated } from "./page-liveness";

export const PAGE_CRASH = "PageCrash";
export const PAGE_CRASH_MESSAGE = "The page stopped while visible";
// How long a report waits for the collector's answer. The transporter returns
// without sending when it has no API key, so the answer would never come.
const DELIVERY_DEADLINE_MS = 35_000;

export interface CrashReporterDeps {
  appId: string;
  /** This page's own id: its snapshot is never a crash. */
  pageId: string;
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
// - It can, and the page was hidden: a background tab the browser froze or
//   discarded. Deleted, not reported.
//
// Like React Native's crash drain, each crash goes in its own batch under the
// dead page's envelope (its session, its user), never this page's, with
// `options.errors.ignore`, `beforeSend` and `enrichEvent` applied. It runs
// whether or not this session is sampled: the dead page's session was.
export class CrashReporter {
  private readonly deps: CrashReporterDeps;
  private readonly previousTabPage: string | null;
  private stopped = false;
  private cancelActivation: (() => void) | null = null;

  constructor(deps: CrashReporterDeps) {
    this.deps = deps;
    // Read before this page records itself as the tab's latest.
    this.previousTabPage = readTabPage(deps.appId);
  }

  start(): void {
    // A prerendered page reports once it's shown, like everything it sends.
    this.cancelActivation = whenActivated(() => {
      this.run().catch(handleError);
    });
  }

  stop(): void {
    this.stopped = true;
    this.cancelActivation?.();
    this.cancelActivation = null;
  }

  /** Deletes every snapshot unsent: no session is sampled (`sessionSampleRate: 0`). */
  discardAll(): void {
    for (const snapshot of this.deps.store.list()) {
      if (snapshot.pageId !== this.deps.pageId) this.deps.store.remove(snapshot.pageId);
    }
  }

  async run(): Promise<void> {
    const locks = webLocks();
    if (!locks) return;
    for (const snapshot of this.deps.store.list()) {
      if (this.stopped) return;
      if (snapshot.pageId === this.deps.pageId) continue;
      if (Date.now() - snapshot.lastSeenAt > MAX_SNAPSHOT_AGE_MS) {
        this.deps.store.remove(snapshot.pageId);
        continue;
      }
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
    if (!snapshot.visible) {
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
    let event = enricher.enrich({
      type: "exception",
      // When the page was last seen alive, not now.
      timestamp: msToNs(snapshot.lastSeenAt),
      attributes: this.attributes(snapshot),
    }) as BaseEvent;

    // The pool would run these; this send doesn't go through it. A throwing
    // beforeSend drops the event, as the pool does. A throwing or unusable
    // enrichEvent leaves the event as built: a crash is worth more than what
    // the hook would have added.
    const beforeSend = options?.beforeSend as ((event: BaseEvent) => boolean) | undefined;
    if (beforeSend) {
      try {
        if (!beforeSend(event)) return true;
      } catch (error) {
        handleError(error);
        return true;
      }
    }
    const enrichEvent = options?.enrichEvent as ((event: BaseEvent) => BaseEvent) | undefined;
    if (enrichEvent) {
      try {
        const copy = JSON.parse(JSON.stringify(event)) as BaseEvent;
        const enriched = enrichEvent(copy) ?? copy;
        if (isUsableEvent(enriched)) event = enriched;
      } catch (error) {
        handleError(error);
      }
    }
    return this.send(snapshot, event);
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
        // This tab's previous page, reloaded or navigated from: most likely
        // the user saw it die. Otherwise found on a later visit.
        found_by: snapshot.pageId === this.previousTabPage ? "same-tab" : "later-visit",
        // The same on every retry, so a duplicate can be recognised.
        crash_report_id: snapshot.pageId,
        page_started_at: snapshot.startedAt,
        last_seen_at: snapshot.lastSeenAt,
        ...(snapshot.lastAction ? { last_action: snapshot.lastAction } : {}),
      },
    };
  }

  // One batch, under the dead page's envelope. Resolves whether the collector
  // accepted it: the transporter counts any answer as sent, so the sender
  // reports the status back here.
  private async send(snapshot: PageSnapshot, event: BaseEvent): Promise<boolean> {
    let settle: (delivered: boolean) => void = () => {};
    const delivered = new Promise<boolean>((resolve) => {
      settle = resolve;
    });
    const sendBatch = this.deps.sendBatch ?? createWebBatchSender();
    const transporter = new Transporter({
      config: this.deps.config,
      sendBatch: (endpoint, request, options) => {
        const sent = sendBatch(endpoint, request, options);
        sent.then(
          (response) => settle((response as { ok?: boolean } | undefined)?.ok === true),
          () => settle(false)
        );
        return sent;
      },
    });
    await transporter.send({ sessionAttributes: snapshot.session, events: [event] });

    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        delivered,
        new Promise<boolean>((resolve) => {
          deadline = setTimeout(() => resolve(false), DELIVERY_DEADLINE_MS);
        }),
      ]);
    } finally {
      if (deadline) clearTimeout(deadline);
    }
  }
}
