import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DialogPauses } from "./dialog-pauses";

describe("DialogPauses", () => {
  let now: number;
  let hostAlert: ReturnType<typeof vi.fn>;
  const saved = Object.getOwnPropertyDescriptor(window, "alert");
  let pauses: DialogPauses;

  beforeEach(() => {
    now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    // A dialog that's open for 3 s.
    hostAlert = vi.fn(() => {
      now += 3_000;
      return undefined;
    });
    Object.defineProperty(window, "alert", { value: hostAlert, writable: true, configurable: true });
    pauses = new DialogPauses();
  });

  afterEach(() => {
    pauses.stop();
    vi.restoreAllMocks();
    if (saved) Object.defineProperty(window, "alert", saved);
  });

  it("records how long a dialog held the page", () => {
    pauses.start();
    window.alert("hi");
    expect(hostAlert).toHaveBeenCalledWith("hi");
    expect(pauses.overlapMs(0, 10_000)).toBe(3_000);
    // Only the part inside the window counts.
    expect(pauses.overlapMs(2_000, 3_000)).toBe(1_000);
    expect(pauses.overlapMs(5_000, 6_000)).toBe(0);
  });

  it("passes the dialog's result through and records it even when it throws", () => {
    pauses.start();
    (window as unknown as { confirm: unknown }).confirm = undefined;
    hostAlert.mockImplementationOnce(() => {
      now += 500;
      throw new Error("blocked by sandbox");
    });
    expect(() => window.alert("x")).toThrow("blocked by sandbox");
    expect(pauses.overlapMs(0, 10_000)).toBe(500);
  });

  it("restores the page's own dialog when stopped", () => {
    pauses.start();
    expect(window.alert).not.toBe(hostAlert);
    pauses.stop();
    expect(window.alert).toBe(hostAlert);
  });
});
