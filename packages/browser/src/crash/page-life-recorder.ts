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
}

// Records that this page is alive, so a later page load can tell whether it
// died: a snapshot in localStorage, kept while the page holds its Web Lock
// (see page-liveness.ts).
//
// Written when the page is shown, when its visibility changes, and on actions
// and route changes no more than once per 5 s. Deleted, and the lock let go,
// when the page is left: on `beforeunload` as well as `pagehide`, since
// Firefox decides whether a page can go in the back/forward cache before
// `pagehide` runs, and a page holding a lock can't. A page restored from that
// cache takes its lock again and writes a new snapshot. A page whose leave was
// cancelled (a "leave site?" prompt, a download link) records again on the
// user's next action.
export class PageLifeRecorder {
  private readonly deps: PageLifeRecorderDeps;
  private readonly lockName: string;
  private readonly startedAt = Date.now();
  private started = false;
  // Shown at least once: a prerendered page records only from activation.
  private activated = false;
  // Why there's no snapshot now: the page is being left, or is in the
  // back/forward cache. Writes wait until it's back.
  private leaving: "beforeunload" | "pagehide" | null = null;
  private release: (() => void) | null = null;
  private lockRequest: Promise<boolean> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastWriteAt = Number.NEGATIVE_INFINITY;
  private lastAction: { type: string; target: string } | undefined;
  private cancelActivation: (() => void) | null = null;

  constructor(deps: PageLifeRecorderDeps) {
    this.deps = deps;
    this.lockName = pageLockName(deps.appId, deps.pageId);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    document.addEventListener("visibilitychange", this.onVisibilityChange);
    window.addEventListener("beforeunload", this.onBeforeUnload);
    // Capture, so this runs before the SDK's own pagehide send.
    window.addEventListener("pagehide", this.onPageHide, true);
    window.addEventListener("pageshow", this.onPageShow);
    // A prerendered page isn't shown yet: nobody can see it die.
    this.cancelActivation = whenActivated(() => {
      this.activated = true;
      writeTabPage(this.deps.appId, this.deps.pageId);
      this.writeNow();
    });
  }

  /** Stops recording and deletes this page's snapshot: the SDK was destroyed. */
  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.cancelActivation?.();
    this.cancelActivation = null;
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    window.removeEventListener("beforeunload", this.onBeforeUnload);
    window.removeEventListener("pagehide", this.onPageHide, true);
    window.removeEventListener("pageshow", this.onPageShow);
    this.detach();
  }

  /** An event the SDK accepted: an action or a route change updates the snapshot. */
  noteEvent(event: BaseEvent): void {
    if (!this.started) return;
    try {
      if (event.type === "dom.event") {
        const attributes = event.attributes as { dom_event_type?: unknown; dom_event_selector?: unknown };
        this.lastAction = {
          type: typeof attributes.dom_event_type === "string" ? attributes.dom_event_type : "",
          target: typeof attributes.dom_event_selector === "string" ? attributes.dom_event_selector : "",
        };
        // The user is still here: a leave they cancelled is over.
        if (this.leaving === "beforeunload") this.leaving = null;
        this.scheduleWrite();
      } else if (event.type === "navigation") {
        this.scheduleWrite();
      }
    } catch (error) {
      handleError(error);
    }
  }

  /** The envelope changed (the user, the session id): record it soon, or now. */
  touch(immediately = false): void {
    if (immediately) this.writeNow();
    else this.scheduleWrite();
  }

  private scheduleWrite(): void {
    if (!this.started || !this.activated || this.leaving) return;
    const wait = this.lastWriteAt + SNAPSHOT_INTERVAL_MS - Date.now();
    if (wait <= 0) {
      this.writeNow();
    } else if (this.timer === null) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.writeNow();
      }, wait);
    }
  }

  private writeNow(): void {
    if (!this.started || !this.activated || this.leaving) return;
    this.clearTimer();
    this.lastWriteAt = Date.now();
    void this.holdLock().then((held) => {
      // Left, or stopped, while the lock was being granted.
      if (!held || !this.started || this.leaving) return;
      try {
        this.deps.store.write(this.snapshot());
      } catch (error) {
        handleError(error);
      }
    });
  }

  private snapshot(): PageSnapshot {
    return {
      v: 1,
      pageId: this.deps.pageId,
      session: envelopeForSnapshot(this.deps.envelope()),
      view: this.deps.view(),
      ...(this.lastAction ? { lastAction: this.lastAction } : {}),
      startedAt: this.startedAt,
      lastSeenAt: Date.now(),
      visible: document.visibilityState !== "hidden",
    };
  }

  // Resolves true once this page holds its lock.
  private holdLock(): Promise<boolean> {
    if (this.release) return Promise.resolve(true);
    if (this.lockRequest) return this.lockRequest;
    const locks = webLocks();
    if (!locks) return Promise.resolve(false);
    const request = new Promise<boolean>((granted) => {
      try {
        locks
          .request(
            this.lockName,
            () =>
              new Promise<void>((release) => {
                this.lockRequest = null;
                if (!this.started || this.leaving) {
                  release();
                  granted(false);
                  return;
                }
                this.release = release;
                granted(true);
              })
          )
          .catch(() => {
            this.lockRequest = null;
            granted(false);
          });
      } catch {
        this.lockRequest = null;
        granted(false);
      }
    });
    this.lockRequest = request;
    return request;
  }

  // The snapshot first, then the lock: never a snapshot without its lock.
  private detach(): void {
    this.clearTimer();
    this.deps.store.remove(this.deps.pageId);
    const release = this.release;
    this.release = null;
    release?.();
  }

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private leave(reason: "beforeunload" | "pagehide"): void {
    try {
      // A page in the back/forward cache stays left until it's shown again.
      if (this.leaving !== "pagehide") this.leaving = reason;
      this.detach();
    } catch (error) {
      handleError(error);
    }
  }

  private onBeforeUnload = (): void => this.leave("beforeunload");

  private onPageHide = (): void => this.leave("pagehide");

  private onPageShow = (event: PageTransitionEvent): void => {
    if (!event.persisted) return;
    this.leaving = null;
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
