import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ConfigManager } from "@groundcover/rum-core/config/config-manager";
import { EventEnricher } from "@groundcover/rum-core/events/event-enricher";
import type { EventsPool } from "@groundcover/rum-core/events/events-pool";
import type { BaseEvent } from "@groundcover/rum-core/events/types";
import { msToNs } from "@groundcover/rum-core/common/global";
import { HangsListener, MAX_HANG_MS } from "./hangs-listener";
import { POSITION_WAIT_MS } from "../hangs/script-positions";
import type { LoafEntry, LoafScript } from "../hangs/long-animation-frames";

// A PerformanceObserver that lists long-animation-frame, so the tests hand
// the listener frames as the browser would.
let deliver: ((entries: LoafEntry[]) => void) | null = null;
let observeOptions: unknown;
class FakeObserver {
  static supportedEntryTypes = ["long-animation-frame"];
  constructor(private readonly callback: (list: { getEntries(): LoafEntry[] }) => void) {}
  observe(options: unknown) {
    observeOptions = options;
    deliver = (entries) => this.callback({ getEntries: () => entries });
  }
  disconnect() {
    deliver = null;
  }
}

// The page's fetch, as the script reader takes it when it loads.
const fetchStub = vi.hoisted(() => {
  const stub = vi.fn();
  globalThis.fetch = stub as unknown as typeof fetch;
  return stub;
});

const APP_SCRIPT = "https://app.example.com/assets/index-3f9a.js";
const BUNDLE = `${"x".repeat(100)}\nfunction applyFilters(){}`;

const script = (overrides: Partial<LoafScript> = {}): LoafScript => ({
  duration: 3_000,
  pauseDuration: 0,
  invoker: "BUTTON#checkout.onclick",
  invokerType: "event-listener",
  sourceURL: APP_SCRIPT,
  sourceFunctionName: "applyFilters",
  sourceCharPosition: 101,
  ...overrides,
});

const frame = (overrides: Partial<LoafEntry> = {}): LoafEntry => ({
  startTime: 1_000,
  duration: 3_100,
  blockingDuration: 3_050,
  scripts: [script()],
  ...overrides,
});

describe("HangsListener (Long Animation Frames)", () => {
  const savedObserver = Object.getOwnPropertyDescriptor(globalThis, "PerformanceObserver");
  let addEvent: ReturnType<typeof vi.fn>;
  let listener: HangsListener;

  const start = (options: Record<string, unknown> = {}) => {
    const config = new ConfigManager();
    config.initialize({ appId: "app", options: { enabledEvents: ["hangs"], ...options } } as never);
    listener = new HangsListener({ config, eventsPool: { addEvent } as unknown as EventsPool, enricher: new EventEnricher() });
    listener.initialize();
  };

  const hangs = (): BaseEvent[] =>
    addEvent.mock.calls.map(([event]) => event as BaseEvent).filter((event) => event.attributes?.error_type === "AppHang");

  // The first frame as it goes on the wire: the enricher flattens nested
  // attributes, so each stack frame's keys carry its index.
  const frameOf = (event: BaseEvent) => {
    const [first] = (event.attributes!.error_stacktrace as Array<Record<string, unknown>>) ?? [];
    return first
      ? {
          filename: first["error_stacktrace[0].filename"],
          function: first["error_stacktrace[0].function"],
          lineno: first["error_stacktrace[0].lineno"],
          colno: first["error_stacktrace[0].colno"],
        }
      : undefined;
  };

  const settle = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  };

  beforeEach(() => {
    Object.defineProperty(globalThis, "PerformanceObserver", { value: FakeObserver, writable: true, configurable: true });
    window.location.href = "https://app.example.com/orders/1234";
    addEvent = vi.fn();
    fetchStub.mockReset();
    fetchStub.mockImplementation(async () => new Response(BUNDLE, { status: 200, headers: { "content-type": "text/javascript" } }));
  });

  afterEach(() => {
    listener?.destroy();
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (savedObserver) Object.defineProperty(globalThis, "PerformanceObserver", savedObserver);
    else delete (globalThis as Record<string, unknown>).PerformanceObserver;
  });

  it("observes buffered frames, so a freeze during load still counts", () => {
    start();
    expect(observeOptions).toEqual({ type: "long-animation-frame", buffered: true });
  });

  it("sends a frame over the 2 s default as an AppHang with its position", async () => {
    start();
    // The machine slept for 10 hours since the page loaded: the performance
    // clock stood still, the wall clock didn't.
    const now = performance.timeOrigin + 5_000 + 36_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    vi.spyOn(performance, "now").mockReturnValue(5_000);
    deliver!([frame()]);
    await settle();

    const [hang, ...rest] = hangs();
    expect(rest).toHaveLength(0);
    expect(hang).toMatchObject({
      type: "exception",
      attributes: {
        error_type: "AppHang",
        error_handled: false,
        error_message: "Page stopped responding",
        error_fingerprint: "AppHang",
        "error_metadata.cause": "script",
        "error_metadata.route": "/orders/#",
        "error_metadata.script_invoker_type": "event-listener",
        "error_metadata.script_function": "applyFilters",
        "error_metadata.position": "script-text",
        "error_metadata.detector": "long-animation-frame",
      },
    });
    expect(frameOf(hang!)).toEqual({ filename: APP_SCRIPT, function: "applyFilters", lineno: 2, colno: 1 });
    // When the thread stopped, from the wall clock: 4 s before now, not 4 s
    // after the page's time origin.
    expect(hang!.timestamp).toBe(msToNs(now - 4_000));
  });

  it("doesn't send a frame under the threshold", async () => {
    start();
    deliver!([frame({ duration: 1_999, scripts: [script({ duration: 1_990 })] })]);
    await settle();
    expect(hangs()).toHaveLength(0);
  });

  it("sends a frame that took long to be drawn while the thread was idle as a slow frame, not a blocked thread", async () => {
    start();
    deliver!([
      // A page waiting for its stylesheets, and one undrawn around a little work.
      frame({ duration: 2_814, blockingDuration: 0, scripts: [] }),
      frame({ duration: 10_468, blockingDuration: 347, scripts: [script({ duration: 211 })] }),
    ]);
    // Synchronously: no script is credited, so none is read.
    expect(fetchStub).not.toHaveBeenCalled();
    expect(hangs().map((hang) => hang.attributes)).toMatchObject([
      {
        error_message: "Page stopped responding",
        error_fingerprint: "AppHang",
        "error_metadata.cause": "slow-frame",
        "error_metadata.route": "/orders/#",
        "error_metadata.kind": "slow-frame",
        "error_metadata.hang_duration_ms": 2_814,
      },
      {
        error_message: "Page stopped responding",
        error_fingerprint: "AppHang",
        "error_metadata.cause": "slow-frame",
        "error_metadata.route": "/orders/#",
        "error_metadata.kind": "slow-frame",
        "error_metadata.blocking_duration_ms": 347,
      },
    ]);
    expect(hangs().map(frameOf)).toEqual([undefined, undefined]);
  });

  it("sends how long the thread was busy, with the frame's whole duration and its rendering beside it", async () => {
    start();
    deliver!([frame({ duration: 4_000, blockingDuration: 3_050, renderStart: 4_900 })]);
    await settle();
    expect(hangs()[0]!.attributes).toMatchObject({
      error_message: "Page stopped responding",
      "error_metadata.kind": "blocked",
      "error_metadata.hang_duration_ms": 3_100,
      "error_metadata.frame_duration_ms": 4_000,
      "error_metadata.blocking_duration_ms": 3_050,
      "error_metadata.render_duration_ms": 100,
    });
  });

  it("doesn't read the script of a hang it isn't credited with", async () => {
    start();
    deliver!([frame({ renderStart: 1_100, scripts: [script({ duration: 40 })] })]);
    // Synchronously: there's no position to wait for.
    expect(hangs()).toHaveLength(1);
    expect(fetchStub).not.toHaveBeenCalled();
    expect(frameOf(hangs()[0]!)).toBeUndefined();
    expect(hangs()[0]!.attributes).toMatchObject({ error_fingerprint: "AppHang", "error_metadata.cause": "rendering", "error_metadata.route": "/orders/#" });
  });

  it("uses options.hangThresholdMs", async () => {
    start({ hangThresholdMs: 500 });
    deliver!([frame({ duration: 600 })]);
    await settle();
    expect(hangs()).toHaveLength(1);
  });

  it("leaves time in an alert() out", async () => {
    start();
    deliver!([frame({ duration: 3_500, scripts: [script({ duration: 3_400, pauseDuration: 3_000 })] })]);
    await settle();
    expect(hangs()).toHaveLength(0);
  });

  it("leaves out time in a dialog the SDK saw open when the browser counted less", async () => {
    let now = 1_100;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const saved = Object.getOwnPropertyDescriptor(window, "alert")!;
    onTestFinished(() => void Object.defineProperty(window, "alert", saved));
    const alert = () => {
      now += 3_000;
    };
    Object.defineProperty(window, "alert", { value: alert, writable: true, configurable: true });
    start();
    // Open from 1.1 s to 4.1 s; the frame runs from 1 s.
    window.alert("Saved");
    // The browser counted none of it: 500 ms of code.
    deliver!([frame({ duration: 3_500, scripts: [script({ duration: 3_400, pauseDuration: 0 })] })]);
    // It counted it too: not twice.
    deliver!([frame({ duration: 5_500, blockingDuration: 5_450, scripts: [script({ duration: 5_400, pauseDuration: 3_000 })] })]);
    await settle();
    expect(hangs()).toHaveLength(1);
    expect(hangs()[0]!.attributes).toMatchObject({
      "error_metadata.hang_duration_ms": 2_500,
      "error_metadata.paused_ms": 3_000,
    });
  });

  it("doesn't send a frame longer than 2 minutes", async () => {
    start();
    deliver!([frame({ duration: MAX_HANG_MS + 1 })]);
    await settle();
    expect(hangs()).toHaveLength(0);
  });

  it("leaves out a hang options.errors.ignore matches", async () => {
    start({ errors: { ignore: ["AppHang"] } });
    deliver!([frame()]);
    await settle();
    expect(hangs()).toHaveLength(0);
  });

  it("sends the first three hangs of a group, then one a minute with how many it left out", async () => {
    start();
    // Twelve of the same hang, 5 s apart, then one over a minute after the third.
    deliver!(Array.from({ length: 12 }, (_, i) => frame({ startTime: 1_000 + i * 5_000 })));
    deliver!([frame({ startTime: 1_000 + 2 * 5_000 + 61_000 })]);
    await settle();
    expect(hangs()).toHaveLength(4);
    expect(hangs().map((hang) => hang.attributes?.["error_metadata.skipped_hangs"])).toEqual([
      undefined,
      undefined,
      undefined,
      9,
    ]);
  });

  it("limits each group on its own: a different hang on the page is still sent", async () => {
    start();
    deliver!(Array.from({ length: 5 }, () => frame()));
    deliver!([frame({ scripts: [script({ sourceFunctionName: "renderTable" })] })]);
    await settle();
    expect(hangs().map((hang) => hang.attributes?.["error_metadata.script_function"])).toEqual([
      "applyFilters",
      "applyFilters",
      "applyFilters",
      "renderTable",
    ]);
  });

  it("uses the line and column the browser gave, without reading the script", async () => {
    start();
    deliver!([frame({ scripts: [script({ sourceLine: 7, sourceColumn: 42 })] })]);
    await settle();
    expect(fetchStub).not.toHaveBeenCalled();
    expect(frameOf(hangs()[0]!)).toMatchObject({ lineno: 7, colno: 42 });
    expect(hangs()[0]!.attributes).toMatchObject({ "error_metadata.position": "source-line" });
  });

  it("sends a cross-origin script's hang at once, without a position", () => {
    start();
    deliver!([frame({ scripts: [script({ sourceURL: "https://cdn.example.net/widget.js" })] })]);
    // Synchronously: nothing to wait for.
    expect(hangs()).toHaveLength(1);
    expect(fetchStub).not.toHaveBeenCalled();
    expect(frameOf(hangs()[0]!)).toMatchObject({ filename: "https://cdn.example.net/widget.js", lineno: 0, colno: 0 });
    expect(hangs()[0]!.attributes).toMatchObject({ "error_metadata.position": "none" });
  });

  it("sends it without a position after 3 s", async () => {
    vi.useFakeTimers();
    fetchStub.mockImplementation(() => new Promise(() => {}));
    start();
    deliver!([frame()]);

    await vi.advanceTimersByTimeAsync(POSITION_WAIT_MS - 1);
    expect(hangs()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(hangs()).toHaveLength(1);
  });

  it("sends each hang once, however its wait ends", async () => {
    vi.useFakeTimers();
    let answer: (response: Response) => void = () => {};
    fetchStub.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    start();
    deliver!([frame()]);
    await vi.advanceTimersByTimeAsync(POSITION_WAIT_MS);
    answer(new Response(BUNDLE, { status: 200, headers: { "content-type": "text/javascript" } }));
    vi.useRealTimers();
    await settle();
    expect(hangs()).toHaveLength(1);
  });

  it("sends a hang still waiting for its position when the page is left, and only then", async () => {
    vi.useFakeTimers();
    fetchStub.mockImplementation(() => new Promise(() => {}));
    start();
    deliver!([frame()]);
    await vi.advanceTimersByTimeAsync(0);
    expect(hangs()).toHaveLength(0);

    window.dispatchEvent(new Event("pagehide"));
    expect(hangs()).toHaveLength(1);
    expect(hangs()[0]!.attributes).toMatchObject({ "error_metadata.position": "none" });

    await vi.advanceTimersByTimeAsync(POSITION_WAIT_MS);
    expect(hangs()).toHaveLength(1);
  });

  it("sends the page the hang happened on, though the app navigates while its position is read", async () => {
    let answer: (response: Response) => void = () => {};
    fetchStub.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const config = new ConfigManager();
    config.initialize({ appId: "app", options: { enabledEvents: ["hangs"] } } as never);
    listener = new HangsListener({
      config,
      eventsPool: { addEvent } as unknown as EventsPool,
      enricher: new EventEnricher({
        enrichAttributes: () => ({ location: { path: window.location.pathname } }),
        reservedAttributeKeys: ["location"],
      }),
    });
    listener.initialize();
    deliver!([frame()]);
    await settle();

    history.pushState(null, "", "/receipt");
    answer(new Response(BUNDLE, { status: 200, headers: { "content-type": "text/javascript" } }));
    await settle();

    expect(hangs()[0]!.attributes).toMatchObject({
      error_fingerprint: "AppHang",
      "error_metadata.cause": "script",
      "error_metadata.route": "/orders/#",
      "error_metadata.script_invoker_type": "event-listener",
      "error_metadata.script_function": "applyFilters",
      location: { path: "/orders/1234" },
    });
  });

  it("sends nothing after destroy()", async () => {
    fetchStub.mockImplementation(() => new Promise(() => {}));
    start();
    vi.useFakeTimers();
    deliver!([frame()]);
    listener.destroy();
    await vi.advanceTimersByTimeAsync(POSITION_WAIT_MS);
    expect(deliver).toBeNull();
    expect(hangs()).toHaveLength(0);
  });

  it("redacts a URL in the invoker", async () => {
    start();
    deliver!([
      frame({
        scripts: [script({ invoker: "IMG[src=https://cdn.example.com/a.png?token=secret].onload", invokerType: "event-listener" })],
      }),
    ]);
    await settle();
    expect(JSON.stringify(hangs()[0]!.attributes)).not.toContain("secret");
  });
});

describe("HangsListener (timer probe, where there are no Long Animation Frames)", () => {
  const savedObserver = Object.getOwnPropertyDescriptor(globalThis, "PerformanceObserver");
  // The probe's clocks, moved by hand: a block is both jumping forward while
  // the timer can't fire.
  let perf: number;
  let wall: number;
  let addEvent: ReturnType<typeof vi.fn>;
  let listener: HangsListener;

  class ObserverWithoutFrames {
    static supportedEntryTypes = ["longtask", "event"];
    observe() {}
    disconnect() {}
  }

  const start = (options: Record<string, unknown> = {}) => {
    const config = new ConfigManager();
    config.initialize({ appId: "app", options: { enabledEvents: ["hangs"], ...options } } as never);
    listener = new HangsListener({ config, eventsPool: { addEvent } as unknown as EventsPool, enricher: new EventEnricher() });
    listener.initialize();
  };

  // A tick that runs `elapsedMs` after it was due to start: the main thread
  // was blocked for the part over 1 s.
  const tick = (elapsedMs: number) => {
    perf += elapsedMs;
    wall += elapsedMs;
    vi.advanceTimersByTime(1_000);
  };

  const hangs = (): BaseEvent[] =>
    addEvent.mock.calls.map(([event]) => event as BaseEvent).filter((event) => event.attributes?.error_type === "AppHang");

  beforeEach(() => {
    Object.defineProperty(globalThis, "PerformanceObserver", {
      value: ObserverWithoutFrames,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(document, "readyState", { value: "complete", configurable: true });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    perf = 20_000;
    wall = 1_700_000_000_000;
    vi.spyOn(performance, "now").mockImplementation(() => perf);
    vi.spyOn(Date, "now").mockImplementation(() => wall);
    window.location.href = "https://app.example.com/orders/1234";
    addEvent = vi.fn();
  });

  afterEach(() => {
    listener?.destroy();
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete (document as unknown as Record<string, unknown>).readyState;
    if (savedObserver) Object.defineProperty(globalThis, "PerformanceObserver", savedObserver);
    else delete (globalThis as Record<string, unknown>).PerformanceObserver;
  });

  it("sends a 3 s block as an AppHang from the probe, with no frames and its precision", () => {
    start();
    tick(4_000);

    const [hang, ...rest] = hangs();
    expect(rest).toHaveLength(0);
    expect(hang).toMatchObject({
      type: "exception",
      attributes: {
        error_type: "AppHang",
        error_handled: false,
        error_message: "Page stopped responding",
        error_fingerprint: "AppHang",
        "error_metadata.cause": "timer",
        "error_metadata.route": "/orders/#",
        "error_metadata.detector": "timer-gap",
        "error_metadata.precision_ms": 1_000,
        "error_metadata.hang_duration_ms": 3_000,
      },
    });
    expect(hang!.attributes!.error_stacktrace).toEqual([]);
    expect(hang!.attributes).not.toHaveProperty("error_metadata.scripts");
    // When the tick was due, 3 s before it ran: the block had started by then.
    expect(hang!.timestamp).toBe(msToNs(wall - 3_000));
  });

  it("doesn't send a block under the 2 s default", () => {
    start();
    tick(2_900);
    expect(hangs()).toHaveLength(0);
  });

  it("treats a hangThresholdMs under 1000 as 1000, the finest the probe can measure", () => {
    start({ hangThresholdMs: 250 });
    tick(1_900);
    expect(hangs()).toHaveLength(0);
    tick(2_000);
    expect(hangs()).toHaveLength(1);
  });

  it("leaves time in an alert() out", () => {
    start();
    const alert = vi.fn(() => {
      perf += 3_000;
      wall += 3_000;
    });
    const saved = Object.getOwnPropertyDescriptor(window, "alert")!;
    onTestFinished(() => void Object.defineProperty(window, "alert", saved));
    Object.defineProperty(window, "alert", { value: alert, writable: true, configurable: true });
    listener.destroy();
    start();
    window.alert("Saved");
    tick(1_000);
    expect(alert).toHaveBeenCalled();
    expect(hangs()).toHaveLength(0);
  });

  it("leaves out the \"Leave page?\" prompt the user answered by staying", () => {
    start();
    perf += 500;
    wall += 500;
    window.dispatchEvent(new Event("beforeunload"));
    // The prompt holds the thread for 5 s.
    perf += 5_000;
    wall += 5_000;
    vi.advanceTimersByTime(1_000);
    expect(hangs()).toHaveLength(0);
  });

  it("doesn't send a block longer than 2 minutes: the machine slept with both clocks running", () => {
    start();
    tick(MAX_HANG_MS + 2_000);
    expect(hangs()).toHaveLength(0);
  });

  it("keeps probing however many hangs it has seen, sending the first three of a group", () => {
    start();
    for (let i = 0; i < 12; i++) tick(4_000);
    expect(hangs()).toHaveLength(3);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("rests while nobody is there, and starts again when the user is back", () => {
    start();
    listener.rest();
    expect(vi.getTimerCount()).toBe(0);
    tick(4_000);
    listener.wake();
    tick(1_000);
    tick(4_000);
    expect(hangs()).toHaveLength(1);
  });

  it("stops the probe on destroy()", () => {
    start();
    listener.destroy();
    tick(4_000);
    expect(hangs()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("HangsListener where there are Long Animation Frames", () => {
  it("doesn't start the timer probe", () => {
    const saved = Object.getOwnPropertyDescriptor(globalThis, "PerformanceObserver");
    Object.defineProperty(globalThis, "PerformanceObserver", { value: FakeObserver, writable: true, configurable: true });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const config = new ConfigManager();
      config.initialize({ appId: "app", options: { enabledEvents: ["hangs"] } } as never);
      const listener = new HangsListener({
        config,
        eventsPool: { addEvent: vi.fn() } as unknown as EventsPool,
        enricher: new EventEnricher(),
      });
      listener.initialize();
      expect(vi.getTimerCount()).toBe(0);
      listener.destroy();
    } finally {
      vi.useRealTimers();
      if (saved) Object.defineProperty(globalThis, "PerformanceObserver", saved);
      else delete (globalThis as Record<string, unknown>).PerformanceObserver;
    }
  });
});
