import { describe, expect, it } from "vitest";
import { bucketDuration, hangMessage } from "./hang";

describe("hang helpers", () => {
  it("groups by whole seconds, with the ends open", () => {
    expect(bucketDuration(250)).toBe("<1s");
    expect(bucketDuration(2_000)).toBe("2s");
    expect(bucketDuration(2_999)).toBe("2s");
    expect(bucketDuration(29_999)).toBe("29s");
    expect(bucketDuration(30_000)).toBe("30s+");
  });

  it("says how long the thread was blocked, in whole ms", () => {
    expect(hangMessage(3_140.6)).toBe("Main thread blocked for 3141ms");
  });
});
