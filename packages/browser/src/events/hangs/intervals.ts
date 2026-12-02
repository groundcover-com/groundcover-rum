// Periods on the performance timeline (performance.now() ms): when a dialog
// held the page, or when it was hidden. Only the latest few are kept: the
// detectors ask about the last moments.
const MAX_INTERVALS = 20;

export type Interval = [start: number, end: number | null];

export class Intervals {
  // end is null while the period is still open.
  private readonly items: Interval[] = [];

  /** Starts a period now, or at `at`, and returns it. */
  open(at: number = performance.now()): Interval {
    const item: Interval = [at, null];
    this.items.push(item);
    if (this.items.length > MAX_INTERVALS) this.items.shift();
    return item;
  }

  /** Ends `item`, or the latest period, now. */
  close(item: Interval | undefined = this.items[this.items.length - 1]): void {
    if (item && item[1] === null) item[1] = performance.now();
  }

  /** How much of `start`..`end` the periods cover; an open one runs to `end`. */
  overlapMs(start: number, end: number): number {
    let total = 0;
    for (const [from, to] of this.items) {
      const overlap = Math.min(end, to ?? end) - Math.max(start, from);
      if (overlap > 0) total += overlap;
    }
    return total;
  }
}
