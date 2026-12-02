// When the page was hidden, on the performance timeline, so a detector can
// leave out a hang the user couldn't have seen: work a background tab did.
//
// A hang the user escapes by switching tabs isn't left out by this. While the
// main thread is blocked the browser can't run the visibility change, so the
// page reads hidden only from after the hang.
const MAX_INTERVALS = 20;

export class HiddenIntervals {
  // [start, end] in performance.now() ms; end is null while still hidden.
  private readonly intervals: Array<[number, number | null]> = [];
  private listening = false;

  start(): void {
    if (this.listening || typeof document === "undefined") return;
    this.listening = true;
    if (document.visibilityState === "hidden") this.intervals.push([0, null]);
    document.addEventListener("visibilitychange", this.onChange);
  }

  stop(): void {
    if (!this.listening) return;
    this.listening = false;
    document.removeEventListener("visibilitychange", this.onChange);
  }

  /** Whether the page was hidden at any time from `start` to `end` (performance.now() ms). */
  overlaps(start: number, end: number): boolean {
    return this.intervals.some(([from, to]) => from < end && (to === null || to > start));
  }

  private onChange = (): void => {
    try {
      const now = performance.now();
      const last = this.intervals[this.intervals.length - 1];
      const open = last !== undefined && last[1] === null;
      if (document.visibilityState === "hidden") {
        if (!open) {
          this.intervals.push([now, null]);
          if (this.intervals.length > MAX_INTERVALS) this.intervals.shift();
        }
      } else if (open) {
        last[1] = now;
      }
    } catch {
      // A page that breaks the visibility API just keeps every hang.
    }
  };
}
