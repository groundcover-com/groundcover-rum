// A main-thread hang, as every SDK sends it: an `exception` of type `AppHang`
// (Android's own are `ANR`), with this message, grouped by how long it lasted.
// The backend groups hangs across platforms by these, so they live here once.
export const APP_HANG = "AppHang";

export const hangMessage = (blockedMs: number): string => `Main thread blocked for ${Math.round(blockedMs)}ms`;

/**
 * Group by duration BUCKET, not exact milliseconds, or every hang is its own
 * issue and the pattern (this screen freezes for about 5 s) never shows.
 */
export function bucketDuration(durationMs: number): string {
  if (durationMs < 1_000) return "<1s";
  if (durationMs >= 30_000) return "30s+";
  return `${Math.floor(durationMs / 1_000)}s`;
}
