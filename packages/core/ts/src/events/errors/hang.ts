// A main-thread hang, as every SDK sends it: an `exception` of type `AppHang`
// (Android's own are `ANR`). The type is what the backend knows hangs by on
// every platform, so it lives here once.
//
// The message and the duration bucket below are the React Native SDK's, which
// groups hangs by how long they lasted. The browser SDK sends one message and
// one fingerprint for every hang, with the duration in its metadata (see its
// hang-event.ts), so the two don't share a message.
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
