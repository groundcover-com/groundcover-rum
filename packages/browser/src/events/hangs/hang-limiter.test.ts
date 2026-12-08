import { describe, expect, it } from "vitest";
import { HANG_GROUP_INTERVAL_MS, HANGS_SENT_IN_FULL, HangLimiter } from "./hang-limiter";

const GROUP = "AppHang:rendering:/explore:2s";

describe("HangLimiter", () => {
  it("sends the first hangs of a group, however close together", () => {
    const limiter = new HangLimiter();
    for (let i = 0; i < HANGS_SENT_IN_FULL; i++) {
      expect(limiter.admit(GROUP, 1_000 + i)).toEqual({ send: true, skipped: 0 });
    }
    expect(limiter.admit(GROUP, 2_000)).toEqual({ send: false, skipped: 0 });
  });

  it("then sends one a minute, saying how many went unsent since the last", () => {
    const limiter = new HangLimiter();
    for (let i = 0; i < HANGS_SENT_IN_FULL; i++) limiter.admit(GROUP, 0);
    expect(limiter.admit(GROUP, 20_000).send).toBe(false);
    expect(limiter.admit(GROUP, HANG_GROUP_INTERVAL_MS - 1).send).toBe(false);
    expect(limiter.admit(GROUP, HANG_GROUP_INTERVAL_MS)).toEqual({ send: true, skipped: 2 });
    // The minute counts from the one just sent.
    expect(limiter.admit(GROUP, HANG_GROUP_INTERVAL_MS + 30_000).send).toBe(false);
    expect(limiter.admit(GROUP, 2 * HANG_GROUP_INTERVAL_MS)).toEqual({ send: true, skipped: 1 });
  });

  it("limits each group on its own", () => {
    const limiter = new HangLimiter();
    for (let i = 0; i < 10; i++) limiter.admit(GROUP, 0);
    expect(limiter.admit("AppHang:event-listener:/checkout:applyFilters", 0)).toEqual({ send: true, skipped: 0 });
  });

  it("sends nothing extra when the clock is set back", () => {
    const limiter = new HangLimiter();
    for (let i = 0; i < HANGS_SENT_IN_FULL; i++) limiter.admit(GROUP, 100_000);
    expect(limiter.admit(GROUP, 0).send).toBe(false);
  });

  it("limits groups past the hundredth together, so a page can't grow it without end", () => {
    const limiter = new HangLimiter();
    for (let i = 0; i < 100; i++) limiter.admit(`group-${i}`, 0);
    for (let i = 0; i < HANGS_SENT_IN_FULL; i++) expect(limiter.admit(`late-${i}`, 0).send).toBe(true);
    expect(limiter.admit("late-again", 0).send).toBe(false);
    // One it already knew is still its own.
    expect(limiter.admit("group-7", 0).send).toBe(true);
  });

  it("starts over after clear()", () => {
    const limiter = new HangLimiter();
    for (let i = 0; i < 10; i++) limiter.admit(GROUP, 0);
    limiter.clear();
    expect(limiter.admit(GROUP, 0)).toEqual({ send: true, skipped: 0 });
  });
});
