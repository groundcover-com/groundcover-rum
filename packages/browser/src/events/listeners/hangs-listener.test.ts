import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigManager } from "@groundcover/rum-core/config/config-manager";
import { EventEnricher } from "@groundcover/rum-core/events/event-enricher";
import type { EventsPool } from "@groundcover/rum-core/events/events-pool";
import type { BaseEvent } from "@groundcover/rum-core/events/types";
import { HangsListener, MAX_HANGS_PER_SESSION, POSITION_WAIT_MS } from "./hangs-listener";
import type { LoafEntry, LoafScript } from "../hangs/long-animation-frames";
import { resetHangThresholdWarningForTests } from "../hangs/hang-threshold";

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
  let sessionId: string;
  let listener: HangsListener;

  const start = (options: Record<string, unknown> = {}) => {
    config = new ConfigManager();
    config.initialize({ appId: "app", options: { enabledEvents: ["hangs"], ...options } } as never);
    listener = new HangsListener(
      { config, eventsPool: { addEvent } as unknown as EventsPool, enricher: new EventEnricher() },
      { sessionId: () => sessionId }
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
    sessionId = "session-a";
    addEvent = vi.fn();
    fetchStub = vi.fn(async () => new Response(BUNDLE, { status: 200, headers: { "content-type": "text/javascript" } }));
    globalThis.fetch = fetchStub as unknown as typeof fetch;
  });

  afterEach(() => {
    listener?.destroy();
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
    // When the thread stopped: the page's time origin plus the frame's start.
    expect(hang!.timestamp).toBe(Math.round((performance.timeOrigin + 1_000) * 1e6));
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
    start();
    deliver!(Array.from({ length: 6 }, () => frame()));
    await settle();
    expect(hangs()).toHaveLength(MAX_HANGS_PER_SESSION);

    // A new session starts its own count.
    sessionId = "session-b";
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
