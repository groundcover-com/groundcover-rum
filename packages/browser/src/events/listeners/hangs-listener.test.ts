import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigManager } from "@groundcover/rum-core/config/config-manager";
import { EventEnricher } from "@groundcover/rum-core/events/event-enricher";
import type { EventsPool } from "@groundcover/rum-core/events/events-pool";
import type { BaseEvent } from "@groundcover/rum-core/events/types";
import { SessionState } from "@groundcover/rum-core/session/session-state";
import { SafeStorage } from "@groundcover/rum-core/common/storage";
import { msToNs } from "@groundcover/rum-core/common/global";
import { HangsListener, MAX_HANG_MS, MAX_HANGS_PER_SESSION, POSITION_WAIT_MS, type HangsListenerOptions } from "./hangs-listener";
import type { LoafEntry, LoafScript } from "../hangs/long-animation-frames";
import { resetHangThresholdWarningForTests } from "../hangs/hang-threshold";
import { PageVisibilityTracker } from "../../platform/page-visibility";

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

// The options as the SDK wires them: the session's allowance in
// sessionStorage, and the page's hidden periods.
let session: SessionState;
let visibility: PageVisibilityTracker;
const newSession = (id: string): SessionState => {
  const state = new SessionState({ storage: new SafeStorage(sessionStorage) });
  state.setSessionId(id);
  return state;
};
const hangOptions = (): HangsListenerOptions => ({
  hangsLeft: () => session.allowanceLeft("hangs", MAX_HANGS_PER_SESSION),
  takeHang: () => session.useAllowance("hangs", MAX_HANGS_PER_SESSION),
  wasHidden: (start, end) => visibility.wasHiddenBetween(start, end),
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
  const savedFetch = globalThis.fetch;
  let config: ConfigManager;
  let addEvent: ReturnType<typeof vi.fn>;
  let fetchStub: ReturnType<typeof vi.fn>;
  let listener: HangsListener;
  let appScript: HTMLScriptElement;

  const start = (options: Record<string, unknown> = {}) => {
    config = new ConfigManager();
    config.initialize({ appId: "app", options: { enabledEvents: ["hangs"], ...options } } as never);
    listener = new HangsListener(
      { config, eventsPool: { addEvent } as unknown as EventsPool, enricher: new EventEnricher() },
      hangOptions()
    );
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
    sessionStorage.clear();
    session = newSession("session-a");
    visibility = new PageVisibilityTracker();
    visibility.start();
    addEvent = vi.fn();
    fetchStub = vi.fn(async () => new Response(BUNDLE, { status: 200, headers: { "content-type": "text/javascript" } }));
    globalThis.fetch = fetchStub as unknown as typeof fetch;
    // The page loaded its bundle as a script: the SDK may read it.
    appScript = document.createElement("script");
    appScript.type = "text/plain";
    appScript.src = APP_SCRIPT;
    document.head.appendChild(appScript);
  });

  afterEach(() => {
    listener?.destroy();
    visibility.stop();
    appScript.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetHangThresholdWarningForTests();
    globalThis.fetch = savedFetch;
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
        error_message: "Main thread blocked for 3100ms",
        error_fingerprint: "AppHang:event-listener:/orders/#:applyFilters",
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

  it("uses options.hangThresholdMs, read when the frame arrives", async () => {
    start({ hangThresholdMs: 500 });
    deliver!([frame({ duration: 600 })]);
    await settle();
    expect(hangs()).toHaveLength(1);

    config.updateConfig({ options: { hangThresholdMs: 5_000 } } as never);
    deliver!([frame({ duration: 3_000 })]);
    await settle();
    expect(hangs()).toHaveLength(1);
  });

  it("leaves time in an alert() out", async () => {
    start();
    deliver!([frame({ duration: 3_500, scripts: [script({ duration: 3_400, pauseDuration: 3_000 })] })]);
    await settle();
    expect(hangs()).toHaveLength(0);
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

  it("sends at most 10 per session, counted across page loads", async () => {
    start();
    deliver!(Array.from({ length: 6 }, () => frame()));
    await settle();
    listener.destroy();

    // The next page of the same session, in the same tab.
    session = new SessionState({ storage: new SafeStorage(sessionStorage) });
    start();
    deliver!(Array.from({ length: 6 }, () => frame()));
    await settle();
    expect(hangs()).toHaveLength(MAX_HANGS_PER_SESSION);

    // A new session starts its own count.
    session.setSessionId("session-b");
    deliver!([frame()]);
    await settle();
    expect(hangs()).toHaveLength(MAX_HANGS_PER_SESSION + 1);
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

  it("sends a hang still waiting for its position as the page is hidden, without one", () => {
    fetchStub.mockImplementation(() => new Promise(() => {}));
    start();
    deliver!([frame()]);
    expect(hangs()).toHaveLength(0);

    listener.flushPending();

    expect(hangs()).toHaveLength(1);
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
    start();
    deliver!([frame()]);
    listener.flushPending();
    await settle();
    expect(hangs()).toHaveLength(1);
  });

  it("sends nothing after destroy()", async () => {
    fetchStub.mockImplementation(() => new Promise(() => {}));
    start();
    deliver!([frame()]);
    listener.destroy();
    listener.flushPending();
    expect(deliver).toBeNull();
    expect(hangs()).toHaveLength(0);
  });

  it("leaves out a frame that ran while the page was hidden", async () => {
    start();
    const setVisibility = (state: string) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
      document.dispatchEvent(new Event("visibilitychange"));
    };
    const hiddenAt = performance.now();
    setVisibility("hidden");
    setVisibility("visible");
    delete (document as { visibilityState?: unknown }).visibilityState;

    deliver!([frame({ startTime: hiddenAt - 1_000, duration: 3_000 })]);
    await settle();
    expect(hangs()).toHaveLength(0);

    // One that ended before the page was hidden still counts.
    deliver!([frame({ startTime: hiddenAt - 4_000, duration: 3_000 })]);
    await settle();
    expect(hangs()).toHaveLength(1);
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
  let config: ConfigManager;
  let listener: HangsListener;

  class ObserverWithoutFrames {
    static supportedEntryTypes = ["longtask", "event"];
    observe() {}
    disconnect() {}
  }

  const start = (options: Record<string, unknown> = {}) => {
    config = new ConfigManager();
    config.initialize({ appId: "app", options: { enabledEvents: ["hangs"], ...options } } as never);
    listener = new HangsListener(
      { config, eventsPool: { addEvent } as unknown as EventsPool, enricher: new EventEnricher() },
      hangOptions()
    );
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
    sessionStorage.clear();
    session = newSession("session-a");
    visibility = new PageVisibilityTracker();
    visibility.start();
    addEvent = vi.fn();
  });

  afterEach(() => {
    listener?.destroy();
    visibility.stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetHangThresholdWarningForTests();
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
        error_message: "Main thread blocked for 3000ms",
        error_fingerprint: "AppHang:timer:/orders/#:3s",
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

  it("leaves out a block that crossed a hidden period", () => {
    start();
    // Hidden and shown again while the thread was held: the tracker sees it
    // before the late tick runs.
    vi.spyOn(visibility, "wasHiddenBetween").mockReturnValue(true);
    tick(4_000);
    expect(hangs()).toHaveLength(0);
  });

  it("rests the probe once the session has sent all its hangs, until a new session", () => {
    start();
    for (let i = 0; i < MAX_HANGS_PER_SESSION; i++) tick(4_000);
    expect(hangs()).toHaveLength(MAX_HANGS_PER_SESSION);
    expect(vi.getTimerCount()).toBe(0);

    listener.wake();
    expect(vi.getTimerCount()).toBe(0);
    session.setSessionId("session-b");
    listener.wake();
    expect(vi.getTimerCount()).toBe(1);
  });

  it("doesn't start the probe in a session that has sent all its hangs", () => {
    for (let i = 0; i < MAX_HANGS_PER_SESSION; i++) session.useAllowance("hangs", MAX_HANGS_PER_SESSION);
    start();
    expect(vi.getTimerCount()).toBe(0);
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
      const listener = new HangsListener(
        { config, eventsPool: { addEvent: vi.fn() } as unknown as EventsPool, enricher: new EventEnricher() },
        { hangsLeft: () => MAX_HANGS_PER_SESSION, takeHang: () => true, wasHidden: () => false }
      );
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
