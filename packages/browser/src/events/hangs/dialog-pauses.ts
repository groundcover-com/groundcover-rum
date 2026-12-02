import { PatchSet, type PatchSpec } from "@groundcover/rum-core/common/patch";

// When a dialog held the page, on the performance timeline: alert(),
// confirm(), prompt() or print(), or the "Leave page?" prompt. The main
// thread is stopped while one is open, but that's the user reading it, not
// the app hanging, so the detectors take that time out of a hang. Chrome's
// Long Animation Frames entries should carry it as `pauseDuration`, but not
// every build counts dialogs there.
//
// Only the top window's dialogs, as they were when the SDK started: a dialog
// from a frame, or from a reference saved before, is counted as a hang.
const DIALOGS = ["alert", "confirm", "prompt", "print"] as const;
// Only the latest few are kept: a hang asks about the last moments.
const MAX_PAUSES = 20;

type Dialog = (...args: unknown[]) => unknown;
// performance.now() ms; end is null while the dialog is open.
type Pause = [start: number, end: number | null];

export class DialogPauses {
  private readonly patches = new PatchSet();
  private readonly pauses: Pause[] = [];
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
    window.addEventListener("beforeunload", this.onBeforeUnload, true);
  }

  stop(): void {
    this.active = false;
    this.patches.restore();
    if (typeof window !== "undefined") window.removeEventListener("beforeunload", this.onBeforeUnload, true);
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

  private open(): Pause {
    const pause: Pause = [performance.now(), null];
    this.pauses.push(pause);
    if (this.pauses.length > MAX_PAUSES) this.pauses.shift();
    return pause;
  }

  // The "Leave page?" prompt opens after the beforeunload listeners and holds
  // the thread until the user answers. The first task after the event runs
  // once it's gone, so the pause runs from the event to that task. Without a
  // prompt, that's a moment.
  private onBeforeUnload = (): void => {
    try {
      const pause = this.open();
      setTimeout(() => (pause[1] = performance.now()), 0);
    } catch {
      // Without the pause, the prompt's time may be counted as a hang.
    }
  };

  private patch(name: (typeof DIALOGS)[number]): PatchSpec<Dialog> {
    const host = window as unknown as Record<string, Dialog>;
    const isActive = () => this.active;
    const open = () => this.open();
    return {
      get: () => host[name]!,
      set: (fn) => {
        host[name] = fn;
      },
      wrap: (original) =>
        function (this: unknown, ...args: unknown[]) {
          if (!isActive()) return original.apply(this, args);
          const pause = open();
          try {
            return original.apply(this, args);
          } finally {
            pause[1] = performance.now();
          }
        },
    };
  }
}
