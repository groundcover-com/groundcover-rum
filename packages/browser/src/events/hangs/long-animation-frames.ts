// Long Animation Frames (LoAF): Chrome and Edge 123+. Each entry is a frame
// that took over 50 ms, with the scripts that ran in it and where each came
// from. The SDK sends the long ones as `AppHang` exceptions (see
// hangs-listener.ts), and INP's attribution carries their scripts.

export const LONG_ANIMATION_FRAME = "long-animation-frame";

/** Whether this browser reports `long-animation-frame` entries. Never throws. */
export function supportsLongAnimationFrames(): boolean {
  try {
    const types: unknown = (globalThis as { PerformanceObserver?: { supportedEntryTypes?: unknown } })
      .PerformanceObserver?.supportedEntryTypes;
    return Array.isArray(types) && types.includes(LONG_ANIMATION_FRAME);
  } catch {
    return false;
  }
}

/**
 * The fields the SDK reads from a `PerformanceScriptTiming`. All optional: the
 * API is new, its shape has changed between Chrome versions, and a field the
 * browser leaves out must not break the hang.
 */
export interface LoafScript {
  duration?: number;
  /** Time spent in alert(), confirm(), prompt() or a synchronous XHR. */
  pauseDuration?: number;
  forcedStyleAndLayoutDuration?: number;
  /** What called the script: `BUTTON#pay.onclick`, `Window.setTimeout`, a script URL. */
  invoker?: string;
  invokerType?: string;
  sourceURL?: string;
  sourceFunctionName?: string;
  /** Offset of the called function in the script's text, or -1 when the browser won't say. */
  sourceCharPosition?: number;
  /** In newer Chrome versions only. */
  sourceLine?: number;
  sourceColumn?: number;
}

/** The fields the SDK reads from a `PerformanceLongAnimationFrameTiming`. */
export interface LoafEntry {
  startTime: number;
  duration: number;
  blockingDuration?: number;
  scripts?: ReadonlyArray<LoafScript>;
}

const finiteNonNegative = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

/** Time the frame spent paused in a dialog or synchronous XHR, which isn't the app's code running. */
export function pausedMs(entry: LoafEntry): number {
  return (entry.scripts ?? []).reduce((sum, script) => sum + finiteNonNegative(script.pauseDuration), 0);
}

/**
 * How long the frame kept the main thread from the user: its duration less its
 * pauses (`paused`, the frame's `pausedMs`). `dialogMs` is the time a dialog was
 * open in the frame as the SDK saw it, used when the browser counted less.
 */
export function blockedMs(entry: LoafEntry, dialogMs = 0, paused = pausedMs(entry)): number {
  return Math.max(0, finiteNonNegative(entry.duration) - Math.max(paused, finiteNonNegative(dialogMs)));
}

/** The script that ran longest in the frame, the first of equals. */
export function heaviestScript(entry: LoafEntry): LoafScript | undefined {
  let heaviest: LoafScript | undefined;
  for (const script of entry.scripts ?? []) {
    if (!heaviest || finiteNonNegative(script.duration) > finiteNonNegative(heaviest.duration)) {
      heaviest = script;
    }
  }
  return heaviest;
}

/**
 * Calls `onEntries` with every long animation frame, starting with the ones
 * already buffered (a freeze while the page loaded, before the SDK started).
 * Returns the function that stops it, or null where the browser has none.
 * Never throws.
 */
export function observeLongAnimationFrames(
  onEntries: (entries: LoafEntry[]) => void
): (() => void) | null {
  if (!supportsLongAnimationFrames()) return null;
  try {
    const observer = new PerformanceObserver((list) => {
      onEntries(list.getEntries() as unknown as LoafEntry[]);
    });
    observer.observe({ type: LONG_ANIMATION_FRAME, buffered: true });
    return () => observer.disconnect();
  } catch {
    return null;
  }
}
