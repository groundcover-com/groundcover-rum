// A page that hangs the same way over and over (every keystroke in one slow
// view) would send a hang every few seconds, and one visit would outweigh
// every other in the hang counts. The first few of a group say it repeats;
// after them one a minute keeps saying it's still happening, with how many
// went unsent since the last.

/** How many hangs of one group are sent before the rest are spaced out. */
export const HANGS_SENT_IN_FULL = 3;
/** After those, at most one hang of the group is sent in this long. */
export const HANG_GROUP_INTERVAL_MS = 60_000;
// Groups remembered per page: routes times what hung there. Past it, new
// groups share one, so a page can't grow this without end.
const MAX_GROUPS = 100;
const OVERFLOW_GROUP = "\u0000overflow";

type Group = { sent: number; lastSentAtMs: number; skipped: number };

export class HangLimiter {
  private readonly groups = new Map<string, Group>();

  /**
   * Whether to send a hang of this group that started at `atMs`, and how many
   * of its group went unsent since the last one sent.
   */
  admit(fingerprint: string, atMs: number): { send: boolean; skipped: number } {
    const key = this.groups.has(fingerprint) || this.groups.size < MAX_GROUPS ? fingerprint : OVERFLOW_GROUP;
    let group = this.groups.get(key);
    if (!group) {
      group = { sent: 0, lastSentAtMs: atMs, skipped: 0 };
      this.groups.set(key, group);
    }
    // A clock set back reads as no time passed: nothing extra is sent.
    const due = group.sent < HANGS_SENT_IN_FULL || atMs - group.lastSentAtMs >= HANG_GROUP_INTERVAL_MS;
    if (!due) {
      group.skipped++;
      return { send: false, skipped: 0 };
    }
    const { skipped } = group;
    group.sent++;
    group.lastSentAtMs = atMs;
    group.skipped = 0;
    return { send: true, skipped };
  }

  clear(): void {
    this.groups.clear();
  }
}
