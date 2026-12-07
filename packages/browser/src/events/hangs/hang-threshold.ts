import { safeWarn } from "@groundcover/rum-core/common/safe-warn";
import {
  DEFAULT_HANG_THRESHOLD_MS,
  MAX_HANG_THRESHOLD_MS,
  MIN_HANG_THRESHOLD_MS,
} from "@/config/constants";

/** `options.hangThresholdMs`, or the default when it's omitted or out of range. Read once, when hangs start. */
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
  safeWarn(
    `[groundcover] hangThresholdMs must be a finite number between ${MIN_HANG_THRESHOLD_MS} and ${MAX_HANG_THRESHOLD_MS} ms; using ${DEFAULT_HANG_THRESHOLD_MS} ms`
  );
  return DEFAULT_HANG_THRESHOLD_MS;
}
