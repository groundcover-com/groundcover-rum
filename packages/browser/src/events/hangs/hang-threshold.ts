import { safeWarn } from "@groundcover/rum-core/common/safe-warn";
import {
  DEFAULT_HANG_THRESHOLD_MS,
  MAX_HANG_THRESHOLD_MS,
  MIN_HANG_THRESHOLD_MS,
} from "@/config/constants";

// The last bad value warned about, so a threshold read on every frame warns
// once per value an app passes, not once per frame.
let warnedFor: unknown = undefined;
let hasWarned = false;

/**
 * `options.hangThresholdMs`, or the default when it's omitted or out of range.
 * Read when a hang is judged, not once at startup, so `updateConfig` applies
 * to the next hang.
 */
export function resolveHangThresholdMs(value: unknown): number {
  if (value === undefined) return DEFAULT_HANG_THRESHOLD_MS;
  if (
    typeof value === "number"
    && Number.isFinite(value)
    && value >= MIN_HANG_THRESHOLD_MS
    && value <= MAX_HANG_THRESHOLD_MS
  ) {
    return value;
  }
  if (!hasWarned || !Object.is(warnedFor, value)) {
    hasWarned = true;
    warnedFor = value;
    safeWarn(
      `[groundcover] hangThresholdMs must be a finite number between ${MIN_HANG_THRESHOLD_MS} and ${MAX_HANG_THRESHOLD_MS} ms; using ${DEFAULT_HANG_THRESHOLD_MS} ms`
    );
  }
  return DEFAULT_HANG_THRESHOLD_MS;
}

/** Test hook: forget which value was warned about. */
export function resetHangThresholdWarningForTests(): void {
  hasWarned = false;
  warnedFor = undefined;
}
