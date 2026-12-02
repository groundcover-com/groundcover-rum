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
