import { describe, expect, it } from "vitest";
import { isEventEnabled } from "./enabled-events";

describe("isEventEnabled", () => {
  it("turns every event on when the list is empty or missing", () => {
    expect(isEventEnabled(undefined, "hangs")).toBe(true);
    expect(isEventEnabled([], "hangs")).toBe(true);
  });

  it("turns on only the events a list names", () => {
    expect(isEventEnabled(["exceptions", "crashes"], "crashes")).toBe(true);
    expect(isEventEnabled(["exceptions"], "crashes")).toBe(false);
  });
});
