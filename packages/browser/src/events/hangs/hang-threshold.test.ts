import { afterEach, describe, expect, it, vi } from "vitest";
import { resetHangThresholdWarningForTests, resolveHangThresholdMs } from "./hang-threshold";

describe("resolveHangThresholdMs", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetHangThresholdWarningForTests();
  });

  it("defaults to 2000 ms when omitted, without a warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(resolveHangThresholdMs(undefined)).toBe(2_000);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([250, 1_000, 5_000, 60_000])("keeps %d ms", (value) => {
    expect(resolveHangThresholdMs(value)).toBe(value);
  });

  it.each([249, 60_001, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, "3000", null])(
    "falls back to 2000 ms for %s, with a warning",
    (value) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(resolveHangThresholdMs(value)).toBe(2_000);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]![0]).toContain("hangThresholdMs");
    }
  );

  it("warns once per bad value, not on every read", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    resolveHangThresholdMs(10);
    resolveHangThresholdMs(10);
    resolveHangThresholdMs(10);
    expect(warn).toHaveBeenCalledTimes(1);
    resolveHangThresholdMs(20);
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
