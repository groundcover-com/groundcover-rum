// Hangs where the browser has no Long Animation Frames (Safari, Firefox): a
// 1-second timer chain, and how late each tick runs. A timer can't fire while
// the main thread is blocked, so a tick late by N ms means the page was blocked
// for at least about N ms. It's a lower bound: a block that starts just after a
// tick is measured up to a full interval short, so the probe can't see a block
// under 1 s at all (`PROBE_PRECISION_MS`).
//
// A late tick isn't always a hang. These are left out:
// - A hidden page: the probe stops on `visibilitychange` to hidden and on
//   `freeze` (and `pagehide`, for the back/forward cache), where browsers
//   throttle or stop timers, and starts again when the page shows. A tick that
//   crossed a hidden period is dropped.
// - A dialog: `alert()` and the like stop the thread while the user reads, so a
//   tick that overlaps one is dropped.
// - A sleeping machine or a clock change: `performance.now()` and `Date.now()`
//   drift apart across the tick, so it's dropped.
//
// It runs in the top frame only (browsers throttle timers in frames, more so
// out of view), and only after load: a page still loading is busy by design,
// and its first frames are the browser's to schedule.

/** The probe's tick interval, and so how finely it measures a hang. */
export const PROBE_INTERVAL_MS = 1_000;
export const PROBE_PRECISION_MS = PROBE_INTERVAL_MS;
// More drift than this between the two clocks over one tick is the machine
// sleeping or the wall clock being set, not the page.
export const MAX_CLOCK_DRIFT_MS = 1_000;

/** A tick that ran late, on the performance timeline (ms). */
export interface TimerGap {
  /** When the tick was due: the hang started no later than this. */
  dueAtMs: number;
  /** When it ran: the hang had ended. */
  ranAtMs: number;
  /** How late it ran: the shortest the hang can have been. */
  lateMs: number;
}

export interface TimerGapProbeOptions {
  /** Called for each late tick that wasn't left out, however late. */
  onGap: (gap: TimerGap) => void;
  /** How long a dialog held the page from `start` to `end` (performance.now() ms). */
  dialogMs: (start: number, end: number) => number;
  /** Whether the page was hidden at any time from `start` to `end`. */
  wasHidden: (start: number, end: number) => boolean;
  /** For tests. */
  clock?: { perf: () => number; wall: () => number };
}

const defaultClock = {
  perf: () => performance.now(),
  wall: () => Date.now(),
};

export class TimerGapProbe {
  private readonly options: TimerGapProbeOptions;
  private readonly clock: { perf: () => number; wall: () => number };
  private timer: ReturnType<typeof setTimeout> | null = null;
  // When the pending tick was scheduled, on both clocks.
  private scheduledPerf = 0;
  private scheduledWall = 0;
  private started = false;
  private frozen = false;

  constructor(options: TimerGapProbeOptions) {
    this.options = options;
    this.clock = options.clock ?? defaultClock;
  }

  /** Whether the probe can run in this window at all: a top frame with timers and a document. */
  static canRun(): boolean {
    try {
      return (
        typeof window !== "undefined" &&
        typeof document !== "undefined" &&
        typeof setTimeout === "function" &&
        typeof performance?.now === "function" &&
        window.top === window
      );
    } catch {
      // Reading `top` can throw in odd embeddings: treat it as a frame.
      return false;
    }
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    document.addEventListener("visibilitychange", this.onLifecycle);
    document.addEventListener("freeze", this.onFreeze);
    document.addEventListener("resume", this.onResume);
    window.addEventListener("pagehide", this.onLifecycle);
    window.addEventListener("pageshow", this.onLifecycle);
    if (document.readyState === "complete") this.schedule();
    else window.addEventListener("load", this.onLoad);
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.cancel();
    document.removeEventListener("visibilitychange", this.onLifecycle);
    document.removeEventListener("freeze", this.onFreeze);
    document.removeEventListener("resume", this.onResume);
    window.removeEventListener("pagehide", this.onLifecycle);
    window.removeEventListener("pageshow", this.onLifecycle);
    window.removeEventListener("load", this.onLoad);
  }

  private visible(): boolean {
    return document.visibilityState !== "hidden" && !this.frozen;
  }

  private schedule(): void {
    if (!this.started || this.timer !== null || !this.visible()) return;
    this.scheduledPerf = this.clock.perf();
    this.scheduledWall = this.clock.wall();
    this.timer = setTimeout(this.tick, PROBE_INTERVAL_MS);
  }

  private cancel(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private tick = (): void => {
    this.timer = null;
    try {
      const ranAt = this.clock.perf();
      const elapsed = ranAt - this.scheduledPerf;
      const wallElapsed = this.clock.wall() - this.scheduledWall;
      const scheduledAt = this.scheduledPerf;
      this.schedule();
      const lateMs = elapsed - PROBE_INTERVAL_MS;
      if (lateMs < PROBE_PRECISION_MS) return;
      if (Math.abs(wallElapsed - elapsed) > MAX_CLOCK_DRIFT_MS) return;
      if (!this.visible() || this.options.wasHidden(scheduledAt, ranAt)) return;
      if (this.options.dialogMs(scheduledAt, ranAt) > 0) return;
      this.options.onGap({ dueAtMs: scheduledAt + PROBE_INTERVAL_MS, ranAtMs: ranAt, lateMs });
    } catch {
      // A broken clock or callback costs this tick, not the chain.
      this.schedule();
    }
  };

  private onLoad = (): void => {
    window.removeEventListener("load", this.onLoad);
    this.schedule();
  };

  // Hidden, shown, left or restored: stop while hidden, start when shown. A
  // pending tick is dropped either way, since it may have crossed the change.
  private onLifecycle = (): void => {
    this.cancel();
    if (document.readyState === "complete") this.schedule();
  };

  private onFreeze = (): void => {
    this.frozen = true;
    this.cancel();
  };

  private onResume = (): void => {
    this.frozen = false;
    this.onLifecycle();
  };
}
