// Long Animation Frames (LoAF): Chrome and Edge 123+. Each entry is a frame
// that took over 50 ms, with the scripts that ran in it and where each came
// from. The SDK sends the long ones as `AppHang` exceptions (see
// hangs-listener.ts).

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
  /** The part of each of the frame's tasks past 50 ms, the frame's rendering counted with its longest task. */
  blockingDuration?: number;
  /** When the frame started rendering, or 0 when it rendered nothing. */
  renderStart?: number;
  scripts?: ReadonlyArray<LoafScript>;
}

// A task blocks from here on: the browser's own line for a long task.
const LONG_TASK_MS = 50;

const finiteNonNegative = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

/** Time the frame spent paused in a dialog or synchronous XHR, which isn't the app's code running. */
export function pausedMs(entry: LoafEntry): number {
  return (entry.scripts ?? []).reduce((sum, script) => sum + finiteNonNegative(script.pauseDuration), 0);
}

/**
 * How long the frame kept the main thread busy. Not the frame's duration: a
 * frame lasts from its first task until it's drawn, and one the browser can't
 * draw yet (a page still waiting for its stylesheets, a window nothing is
 * drawn for) lasts for seconds with the thread idle. The browser's blocking
 * time counts only the part of each task past 50 ms, so the 50 ms it leaves
 * out of the first goes back in. A frame of several long tasks loses 50 ms for
 * each, which the time its scripts ran makes up: they run one after another,
 * never inside each other. Where the browser gives no blocking time, the
 * frame's duration is all there is.
 */
export function busyMs(entry: LoafEntry): number {
  const blocking = entry.blockingDuration;
  if (typeof blocking !== "number" || !Number.isFinite(blocking) || blocking < 0) return entry.duration;
  if (blocking === 0) return 0;
  const scripts = (entry.scripts ?? []).reduce((sum, script) => sum + finiteNonNegative(script.duration), 0);
  return Math.min(entry.duration, Math.max(blocking + LONG_TASK_MS, scripts));
}

/** How long the frame spent rendering: style, layout and paint, with the callbacks that run then. */
export function renderMs(entry: LoafEntry): number {
  const renderStart = finiteNonNegative(entry.renderStart);
  return renderStart > 0 ? Math.max(0, entry.startTime + entry.duration - renderStart) : 0;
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
