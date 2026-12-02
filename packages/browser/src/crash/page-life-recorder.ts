import type { BaseEvent, SessionAttributes } from "@groundcover/rum-core/events/types";
import { handleError } from "@groundcover/rum-core/common/error-handler";
import type { LocationAttributes } from "../config/types";
import { envelopeForSnapshot, type PageSnapshot, type PageSnapshotStore } from "./page-snapshot-store";
import { pageLockName, webLocks, whenActivated, writeTabPage } from "./page-liveness";

/** Actions and route changes update the snapshot at most this often. */
export const SNAPSHOT_INTERVAL_MS = 5_000;

export interface PageLifeRecorderDeps {
  appId: string;
  pageId: string;
  store: PageSnapshotStore;
  /** The batch envelope this page sends under now. */
  envelope: () => SessionAttributes;
  /** The page's view now, as its events carry it. */
  view: () => LocationAttributes | undefined;
  /** Subscribes to the events the SDK accepts, already masked; returns the unsubscribe. */
  observe: (listener: (event: BaseEvent) => void) => () => void;
}

// - waiting: started, but a prerendered page isn't shown yet.
// - recording: keeps its snapshot, and its lock.
// - leaving: `beforeunload` ran; the leave may still be cancelled.
// - cached: `pagehide` ran; the page is in the back/forward cache, or gone.
// - stopped: not started, or the SDK was destroyed.
type State = "waiting" | "recording" | "leaving" | "cached" | "stopped";

// Records that this page is alive, so a later page load can tell whether it
// died: a snapshot in localStorage, kept while the page holds its Web Lock
// (see page-liveness.ts).
//
// Written when the page is shown, when its visibility changes, and after
// actions and route changes no more than once per 5 s, never inside the
// interaction's own task. Deleted, and the lock let go, when the page is left:
// on `beforeunload` as well as `pagehide`, since Firefox decides whether a page
// can go in the back/forward cache before `pagehide` runs, and a page holding a
// lock can't. A page restored from that cache takes its lock again and writes a
// new snapshot. A page whose leave was cancelled (a "leave site?" prompt, a
// download link) records again on the user's next action.
export class PageLifeRecorder {
  private readonly deps: PageLifeRecorderDeps;
  private readonly lockName: string;
  private readonly startedAt = Date.now();
  private state: State = "stopped";
  // This page's lock: resolves to the function that lets it go once granted,
  // or to null when it wasn't granted while the page was recording.
  private lock: Promise<(() => void) | null> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastWriteAt = Number.NEGATIVE_INFINITY;
  private lastAction: { type: string; target: string } | undefined;
  // The view of the latest action or route change, as its event carries it.
  private eventView: LocationAttributes | undefined;
  private unsubscribe: (() => void) | null = null;
  private cancelActivation: (() => void) | null = null;

  constructor(deps: PageLifeRecorderDeps) {
    this.deps = deps;
    this.lockName = pageLockName(deps.appId, deps.pageId);
  }

  start(): void {
    if (this.state !== "stopped") return;
    this.state = "waiting";
    this.unsubscribe = this.deps.observe((event) => this.noteEvent(event));
    document.addEventListener("visibilitychange", this.onVisibilityChange);
    window.addEventListener("beforeunload", this.onBeforeUnload);
    // Capture, so this runs before the SDK's own pagehide send.
    window.addEventListener("pagehide", this.onPageHide, true);
    window.addEventListener("pageshow", this.onPageShow);
    // A prerendered page isn't shown yet: nobody can see it die.
    this.cancelActivation = whenActivated(() => {
      this.state = "recording";
      writeTabPage(this.deps.appId, this.deps.pageId);
      this.writeNow();
    });
  }

  /** Stops recording and deletes this page's snapshot: the SDK was destroyed. */
  stop(): void {
    if (this.state === "stopped") return;
    this.state = "stopped";
    this.cancelActivation?.();
    this.cancelActivation = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    window.removeEventListener("beforeunload", this.onBeforeUnload);
    window.removeEventListener("pagehide", this.onPageHide, true);
    window.removeEventListener("pageshow", this.onPageShow);
    this.detach();
  }

  /** An event the SDK accepted: an action or a route change updates the snapshot. */
  noteEvent(event: BaseEvent): void {
    try {
      if (event.type !== "dom.event" && event.type !== "navigation") return;
      const attributes = event.attributes as {
        dom_event_type?: unknown;
        dom_event_selector?: unknown;
        location?: LocationAttributes;
      };
      if (attributes.location) this.eventView = attributes.location;
      if (event.type === "dom.event") {
        this.lastAction = {
          type: typeof attributes.dom_event_type === "string" ? attributes.dom_event_type : "",
          target: typeof attributes.dom_event_selector === "string" ? attributes.dom_event_selector : "",
        };
        // The user is still here: a leave they cancelled is over.
        if (this.state === "leaving") this.state = "recording";
      }
      this.scheduleWrite();
    } catch (error) {
      handleError(error);
    }
  }

  /** The envelope changed (the user, the session id): record it soon, or now. */
  touch(immediately = false): void {
    if (immediately) this.writeNow();
    else this.scheduleWrite();
  }

  /** The user was cleared: every page's snapshot goes, dead pages' too, and this page records again without them. */
  forgetUser(): void {
    this.deps.store.removeAll();
    this.writeNow();
  }

  // After the current task, and no sooner than 5 s after the last write.
  private scheduleWrite(): void {
    if (this.state !== "recording" || this.timer !== null) return;
    const wait = Math.max(0, this.lastWriteAt + SNAPSHOT_INTERVAL_MS - Date.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      this.writeNow();
    }, wait);
  }

  private writeNow(): void {
    if (this.state !== "recording") return;
    this.clearTimer();
    this.lastWriteAt = Date.now();
    const lock = this.holdLock();
    void lock.then((release) => {
      // Left, or stopped, while the lock was being granted.
      if (!release || this.state !== "recording" || this.lock !== lock) return;
      try {
        this.deps.store.write(this.snapshot());
      } catch (error) {
        handleError(error);
      }
    });
  }

  private snapshot(): PageSnapshot {
    const view = this.eventView ?? this.deps.view();
    this.eventView = undefined;
    return {
      v: 1,
      pageId: this.deps.pageId,
      session: envelopeForSnapshot(this.deps.envelope()),
      view,
      ...(this.lastAction ? { lastAction: this.lastAction } : {}),
      startedAt: this.startedAt,
      lastSeenAt: Date.now(),
      visible: document.visibilityState !== "hidden",
    };
  }

  private holdLock(): Promise<(() => void) | null> {
    if (this.lock) return this.lock;
    const locks = webLocks();
    if (!locks) return Promise.resolve(null);
    const lock = new Promise<(() => void) | null>((granted) => {
      locks
        .request(
          this.lockName,
          () =>
            new Promise<void>((release) => {
              if (this.state === "recording") {
                granted(release);
              } else {
                release();
                granted(null);
              }
            })
        )
        .catch(() => granted(null));
    });
    this.lock = lock;
    // Not held: the next write asks again.
    void lock.then((release) => {
      if (!release && this.lock === lock) this.lock = null;
    });
    return lock;
  }

  // The snapshot first, then the lock: never a snapshot without its lock.
  private detach(): void {
    this.clearTimer();
    this.deps.store.remove(this.deps.pageId);
    const lock = this.lock;
    this.lock = null;
    void lock?.then((release) => release?.());
  }

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private onBeforeUnload = (): void => {
    try {
      if (this.state === "recording") this.state = "leaving";
      this.detach();
    } catch (error) {
      handleError(error);
    }
  };

  private onPageHide = (): void => {
    try {
      if (this.state === "recording" || this.state === "leaving") this.state = "cached";
      this.detach();
    } catch (error) {
      handleError(error);
    }
  };

  private onPageShow = (event: PageTransitionEvent): void => {
    if (!event.persisted || this.state !== "cached") return;
    this.state = "recording";
    // Back in this tab: its latest page again.
    writeTabPage(this.deps.appId, this.deps.pageId);
    this.writeNow();
  };

  private onVisibilityChange = (): void => {
    try {
      this.writeNow();
    } catch (error) {
      handleError(error);
    }
  };
}
