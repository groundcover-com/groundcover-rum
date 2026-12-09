import { afterEach, describe, expect, it } from "vitest";
import {
  busyMs,
  heaviestScript,
  observeLongAnimationFrames,
  pausedMs,
  renderMs,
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

  it("counts the time the thread was busy, not how long the frame took to be drawn", () => {
    // One 3.1 s task: all of it but the first 50 ms is blocking.
    expect(busyMs({ startTime: 0, duration: 3_100, blockingDuration: 3_050 })).toBe(3_100);
    // A page waiting for its stylesheets: 2.8 s until it was drawn, no task over 50 ms.
    expect(busyMs({ startTime: 0, duration: 2_814, blockingDuration: 0 })).toBe(0);
    // Ten seconds undrawn around 400 ms of work.
    expect(busyMs({ startTime: 0, duration: 10_468, blockingDuration: 347 })).toBe(397);
    // Never more than the frame.
    expect(busyMs({ startTime: 0, duration: 3_000, blockingDuration: 2_990 })).toBe(3_000);
  });

  it("counts a frame of several long tasks in full: the browser leaves 50 ms out of each", () => {
    // Two 1 s tasks: 950 ms of blocking each, so blocking + 50 would say 1,950.
    const scripts = [{ duration: 1_000 }, { duration: 1_000 }];
    expect(busyMs({ startTime: 0, duration: 2_100, blockingDuration: 1_900, scripts })).toBe(2_000);
    // Scripts that ran for a moment of a long task add nothing.
    expect(busyMs({ startTime: 0, duration: 3_100, blockingDuration: 3_050, scripts: [{ duration: 40 }] })).toBe(3_100);
    // An idle frame stays idle, whatever short scripts it ran.
    expect(busyMs({ startTime: 0, duration: 2_814, blockingDuration: 0, scripts: [{ duration: 30 }, { duration: 45 }] })).toBe(0);
  });

  it("falls back to the frame's duration where the browser gives no blocking time", () => {
    expect(busyMs({ startTime: 0, duration: 3_100 })).toBe(3_100);
    expect(busyMs({ startTime: 0, duration: 3_100, blockingDuration: Number.NaN })).toBe(3_100);
  });

  it("measures rendering from when it started to the frame's end, and none for a frame that drew nothing", () => {
    expect(renderMs({ startTime: 1_000, duration: 3_000, renderStart: 1_800 })).toBe(2_200);
    expect(renderMs({ startTime: 1_000, duration: 3_000, renderStart: 0 })).toBe(0);
    expect(renderMs({ startTime: 1_000, duration: 3_000 })).toBe(0);
  });

  it("credits the script that ran longest, the first of equals", () => {
    const a = { duration: 100, sourceFunctionName: "a" };
    const b = { duration: 900, sourceFunctionName: "b" };
    const c = { duration: 900, sourceFunctionName: "c" };
    expect(heaviestScript({ startTime: 0, duration: 1_000, scripts: [a, b, c] })).toBe(b);
    expect(heaviestScript({ startTime: 0, duration: 1_000 })).toBeUndefined();
  });
});
