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

  it("passes the dialog's result through", () => {
    const savedConfirm = Object.getOwnPropertyDescriptor(window, "confirm");
    const hostConfirm = vi.fn(() => {
      now += 2_000;
      return true;
    });
    Object.defineProperty(window, "confirm", { value: hostConfirm, writable: true, configurable: true });
    try {
      pauses.start();
      expect(window.confirm("Delete?")).toBe(true);
      expect(hostConfirm).toHaveBeenCalledWith("Delete?");
      expect(pauses.overlapMs(0, 10_000)).toBe(2_000);
    } finally {
      pauses.stop();
      if (savedConfirm) Object.defineProperty(window, "confirm", savedConfirm);
      else delete (window as unknown as Record<string, unknown>).confirm;
    }
  });

  it("records the pause even when the dialog throws", () => {
    pauses.start();
    hostAlert.mockImplementationOnce(() => {
      now += 500;
      throw new Error("blocked by sandbox");
    });
    expect(() => window.alert("x")).toThrow("blocked by sandbox");
    expect(pauses.overlapMs(0, 10_000)).toBe(500);
  });

  it("counts the \"Leave page?\" prompt, from beforeunload to the next task", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      pauses.start();
      window.dispatchEvent(new Event("beforeunload"));
      // The prompt is open for 4 s; the user stays.
      now += 4_000;
      expect(pauses.overlapMs(0, 10_000)).toBe(9_000);
      vi.runAllTimers();
      expect(pauses.overlapMs(0, 10_000)).toBe(4_000);

      pauses.stop();
      window.dispatchEvent(new Event("beforeunload"));
      vi.runAllTimers();
      expect(pauses.overlapMs(0, 10_000)).toBe(4_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("restores the page's own dialog when stopped", () => {
    pauses.start();
    expect(window.alert).not.toBe(hostAlert);
    pauses.stop();
    expect(window.alert).toBe(hostAlert);
  });
});
