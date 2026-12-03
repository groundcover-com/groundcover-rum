import { afterEach, describe, expect, it } from "vitest";
import {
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

  it("adds up the time the frame's scripts were paused, ignoring nonsense values", () => {
    const entry = {
      startTime: 0,
      duration: 5_000,
      scripts: [{ duration: 4_000, pauseDuration: 3_000 }, { pauseDuration: 500 }, { pauseDuration: Number.NaN }, { pauseDuration: -5 }, {}],
    };
    expect(pausedMs(entry)).toBe(3_500);
  });

  it("credits the script that ran longest, the first of equals", () => {
    const a = { duration: 100, sourceFunctionName: "a" };
    const b = { duration: 900, sourceFunctionName: "b" };
    const c = { duration: 900, sourceFunctionName: "c" };
    expect(heaviestScript({ startTime: 0, duration: 1_000, scripts: [a, b, c] })).toBe(b);
    expect(heaviestScript({ startTime: 0, duration: 1_000 })).toBeUndefined();
  });
});
