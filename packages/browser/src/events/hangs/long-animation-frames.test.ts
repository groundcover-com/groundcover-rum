import { afterEach, describe, expect, it } from "vitest";
import {
  blockedMs,
  heaviestScript,
  observeLongAnimationFrames,
  pausedMs,
  supportsLongAnimationFrames,
} from "./long-animation-frames";

const savedObserver = Object.getOwnPropertyDescriptor(globalThis, "PerformanceObserver");
const setSupportedTypes = (types: unknown) => {
  Object.defineProperty(globalThis, "PerformanceObserver", {
    value: class {
      static supportedEntryTypes = types;
      observe() {}
      disconnect() {}
    },
    writable: true,
    configurable: true,
  });
};

describe("Long Animation Frames", () => {
  afterEach(() => {
    if (savedObserver) Object.defineProperty(globalThis, "PerformanceObserver", savedObserver);
    else delete (globalThis as Record<string, unknown>).PerformanceObserver;
  });

  it("is supported only where the browser lists the entry type", () => {
    setSupportedTypes(["longtask", "long-animation-frame"]);
    expect(supportsLongAnimationFrames()).toBe(true);
    setSupportedTypes(["longtask"]);
    expect(supportsLongAnimationFrames()).toBe(false);
    setSupportedTypes(undefined);
    expect(supportsLongAnimationFrames()).toBe(false);
    delete (globalThis as Record<string, unknown>).PerformanceObserver;
    expect(supportsLongAnimationFrames()).toBe(false);
  });

  it("observes nothing where it isn't supported", () => {
    setSupportedTypes(["longtask"]);
    expect(observeLongAnimationFrames(() => {})).toBeNull();
  });

  it("leaves time paused in dialogs out of the blocked time", () => {
    const entry = {
      startTime: 0,
      duration: 5_000,
      scripts: [{ duration: 4_000, pauseDuration: 3_000 }, { duration: 500, pauseDuration: 0 }],
    };
    expect(pausedMs(entry)).toBe(3_000);
    expect(blockedMs(entry)).toBe(2_000);
  });

  it("counts a dialog the SDK saw open when the browser counted less", () => {
    const entry = { startTime: 0, duration: 3_500, scripts: [{ duration: 3_400, pauseDuration: 0 }] };
    expect(blockedMs(entry, 3_000)).toBe(500);
    expect(blockedMs({ ...entry, scripts: [{ pauseDuration: 3_200 }] }, 3_000)).toBe(300);
  });

  it("ignores missing or nonsense pause values", () => {
    const entry = {
      startTime: 0,
      duration: 3_000,
      scripts: [{ pauseDuration: Number.NaN }, { pauseDuration: -5 }, {}],
    };
    expect(blockedMs(entry)).toBe(3_000);
    expect(blockedMs({ startTime: 0, duration: Number.NaN })).toBe(0);
  });

  it("credits the script that ran longest, the first of equals", () => {
    const a = { duration: 100, sourceFunctionName: "a" };
    const b = { duration: 900, sourceFunctionName: "b" };
    const c = { duration: 900, sourceFunctionName: "c" };
    expect(heaviestScript({ startTime: 0, duration: 1_000, scripts: [a, b, c] })).toBe(b);
    expect(heaviestScript({ startTime: 0, duration: 1_000 })).toBeUndefined();
  });
});
