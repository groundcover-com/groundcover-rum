import { describe, it, expect } from "vitest";
import { isIgnoredError, type IgnoreErrorInput } from "./ignore-errors";

const error = (overrides: Partial<IgnoreErrorInput> = {}): IgnoreErrorInput => ({
  type: "TypeError",
  message: "Cannot read properties of undefined (reading 'id')",
  ...overrides,
});

describe("isIgnoredError", () => {
  it("leaves every error in with no patterns", () => {
    expect(isIgnoredError(error(), undefined)).toBe(false);
    expect(isIgnoredError(error(), [])).toBe(false);
  });

  it("matches a string anywhere in the message, case-sensitively", () => {
    expect(isIgnoredError(error(), ["reading 'id'"])).toBe(true);
    expect(isIgnoredError(error(), ["READING 'id'"])).toBe(false);
    expect(isIgnoredError(error(), ["reading 'name'"])).toBe(false);
  });

  it("matches a RegExp, flags included", () => {
    expect(isIgnoredError(error(), [/^Cannot read/])).toBe(true);
    expect(isIgnoredError(error(), [/^cannot read/i])).toBe(true);
    expect(isIgnoredError(error(), [/^reading/])).toBe(false);
  });

  it("matches the message prefixed by its type", () => {
    expect(isIgnoredError(error(), ["TypeError: Cannot read"])).toBe(true);
    expect(isIgnoredError(error(), [/^TypeError:/])).toBe(true);
    expect(isIgnoredError(error(), [/^RangeError:/])).toBe(false);
  });

  it("matches the message as thrown and as sent after masking", () => {
    const masked = error({ message: "Login failed for a@b.com", sentMessage: "Login failed for [REDACTED]" });
    expect(isIgnoredError(masked, ["for a@b.com"])).toBe(true);
    expect(isIgnoredError(masked, ["Login failed for [REDACTED]"])).toBe(true);
    expect(isIgnoredError(masked, ["RangeError: Login failed for [REDACTED]"])).toBe(false);
    expect(isIgnoredError(masked, ["TypeError: Login failed for [REDACTED]"])).toBe(true);
  });

  it("matches when any pattern does", () => {
    expect(isIgnoredError(error(), ["nope", /also nope/, "reading 'id'"])).toBe(true);
  });

  it("matches the same message every time with a /g or /y RegExp", () => {
    for (const pattern of [/Cannot read/g, /Cannot/y]) {
      expect([1, 2, 3].map(() => isIgnoredError(error(), [pattern]))).toEqual([true, true, true]);
    }
  });

  it("keeps a /y RegExp anchored at the start of the text", () => {
    expect(isIgnoredError(error(), [/reading/y])).toBe(false);
    expect(isIgnoredError(error(), [/TypeError:/y])).toBe(true);
  });

  it("never moves the lastIndex of the app's own RegExp", () => {
    const shared = /Cannot/g;
    shared.lastIndex = 5;
    expect(isIgnoredError(error(), [shared])).toBe(true);
    expect(isIgnoredError(error({ message: "unrelated" }), [shared])).toBe(false);
    expect(shared.lastIndex).toBe(5);
  });

  it("works with a frozen /g RegExp", () => {
    const frozen = Object.freeze(/Cannot read/g);
    expect(isIgnoredError(error(), [frozen])).toBe(true);
    expect(isIgnoredError(error(), [frozen])).toBe(true);
  });

  it("never matches an empty string or a value that isn't a pattern", () => {
    expect(isIgnoredError(error(), [""])).toBe(false);
    expect(isIgnoredError(error(), [42, null, {}] as never)).toBe(false);
  });

  it("skips a pattern that throws and still applies the others", () => {
    const hostile = /x/;
    Object.defineProperty(hostile, "test", {
      value: () => {
        throw new Error("hostile");
      },
    });
    expect(isIgnoredError(error(), [hostile])).toBe(false);
    expect(isIgnoredError(error(), [hostile, "reading 'id'"])).toBe(true);
  });
});
