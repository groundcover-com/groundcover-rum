import { PatchSet, type PatchSpec } from "@groundcover/rum-core/common/patch";

// When alert(), confirm(), prompt() or print() held the page, on the
// performance timeline. The main thread is stopped while one is open, but
// that's the user reading it, not the app hanging, so the detectors take that
// time out of a hang. Chrome's Long Animation Frames entries should carry it
// as `pauseDuration`, but not every build counts dialogs there.
const DIALOGS = ["alert", "confirm", "prompt", "print"] as const;
const MAX_PAUSES = 20;

type Dialog = (...args: unknown[]) => unknown;

export class DialogPauses {
  private readonly patches = new PatchSet();
  // [start, end] in performance.now() ms; end is null while one is open.
  private readonly pauses: Array<[number, number | null]> = [];
  private active = false;

  start(): void {
    if (this.active || typeof window === "undefined") return;
    this.active = true;
    for (const name of DIALOGS) {
      if (typeof (window as unknown as Record<string, unknown>)[name] === "function") {
        // One group per dialog, so a page that froze one keeps the rest.
        this.patches.install([this.patch(name)]);
      }
    }
  }

  stop(): void {
    this.active = false;
    this.patches.restore();
  }

  /** How much of `start`..`end` (performance.now() ms) a dialog held the page. */
  overlapMs(start: number, end: number): number {
    let total = 0;
    for (const [from, to] of this.pauses) {
      const overlap = Math.min(end, to ?? end) - Math.max(start, from);
      if (overlap > 0) total += overlap;
    }
    return total;
  }

  private patch(name: (typeof DIALOGS)[number]): PatchSpec<Dialog> {
    const host = window as unknown as Record<string, Dialog>;
    const pauses = this.pauses;
    const isActive = () => this.active;
    return {
      get: () => host[name]!,
      set: (fn) => {
        host[name] = fn;
      },
      wrap: (original) =>
        function (this: unknown, ...args: unknown[]) {
          if (!isActive()) return original.apply(this, args);
          const pause: [number, number | null] = [performance.now(), null];
          pauses.push(pause);
          if (pauses.length > MAX_PAUSES) pauses.shift();
          try {
            return original.apply(this, args);
          } finally {
            pause[1] = performance.now();
          }
        },
    };
  }
}
