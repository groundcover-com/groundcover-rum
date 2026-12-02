import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROBE_INTERVAL_MS, TimerGapProbe, type TimerGap, type TimerGapProbeOptions } from "./timer-gap-probe";

// The probe's clocks, moved by hand: a block is both clocks jumping forward
// while the timer can't fire.
let perf: number;
let wall: number;
const clock = { perf: () => perf, wall: () => wall };

function setDocument(property: "visibilityState" | "readyState", value: string): void {
  Object.defineProperty(document, property, { value, configurable: true });
}
function resetDocument(): void {
  delete (document as unknown as Record<string, unknown>).visibilityState;
  delete (document as unknown as Record<string, unknown>).readyState;
}

describe("TimerGapProbe", () => {
  let gaps: TimerGap[];
  let probe: TimerGapProbe;

  const startProbe = (overrides: Partial<TimerGapProbeOptions> = {}) => {
    probe = new TimerGapProbe({
      onGap: (gap) => gaps.push(gap),
      dialogMs: () => 0,
      wasHidden: () => false,
      clock,
      ...overrides,
    });
    probe.start();
  };

  // One tick that runs `elapsedMs` after it was scheduled: anything over the
  // 1 s interval is time the main thread was blocked. `wallMs` is how far
  // Date.now() moved meanwhile.
  const tick = (elapsedMs = PROBE_INTERVAL_MS, wallMs = elapsedMs) => {
    perf += elapsedMs;
    wall += wallMs;
    vi.advanceTimersByTime(PROBE_INTERVAL_MS);
  };

  const hide = () => {
    setDocument("visibilityState", "hidden");
    document.dispatchEvent(new Event("visibilitychange"));
  };
  const show = () => {
    setDocument("visibilityState", "visible");
    document.dispatchEvent(new Event("visibilitychange"));
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    perf = 5_000;
    wall = 1_700_000_000_000;
    gaps = [];
    setDocument("readyState", "complete");
    setDocument("visibilityState", "visible");
  });

  afterEach(() => {
    probe?.stop();
    vi.useRealTimers();
    resetDocument();
  });

  it("reports a tick that ran 3 s late as a gap that started when it was due", () => {
    startProbe();
    tick(4_000);
    expect(gaps).toEqual([{ dueAtMs: 6_000, ranAtMs: 9_000, lateMs: 3_000 }]);
  });

  it("reports nothing for a tick less than 1 s late", () => {
    startProbe();
    tick(1_000);
    tick(1_900);
    expect(gaps).toEqual([]);
  });

  it("keeps ticking after a gap", () => {
    startProbe();
    tick(4_000);
    tick(1_000);
    tick(3_500);
    expect(gaps.map((gap) => gap.lateMs)).toEqual([3_000, 2_500]);
  });

  it("stops while the page is hidden, and starts again when it shows", () => {
    startProbe();
    hide();
    // The tab sits in the background for a minute.
    tick(60_000);
    expect(vi.getTimerCount()).toBe(0);
    show();
    tick(1_000);
    expect(gaps).toEqual([]);
    tick(3_000);
    expect(gaps.map((gap) => gap.lateMs)).toEqual([2_000]);
  });

  it("stops while the page is frozen, and starts again when it resumes", () => {
    startProbe();
    document.dispatchEvent(new Event("freeze"));
    tick(30_000);
    expect(vi.getTimerCount()).toBe(0);
    document.dispatchEvent(new Event("resume"));
    tick(1_000);
    expect(gaps).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("starts over when the page comes back from the back/forward cache", () => {
    startProbe();
    window.dispatchEvent(new Event("pagehide"));
    perf += 120_000;
    wall += 120_000;
    window.dispatchEvent(new Event("pageshow"));
    tick(1_000);
    expect(gaps).toEqual([]);
  });

  it("drops a tick that overlapped a dialog", () => {
    const dialogMs = vi.fn(() => 2_800);
    startProbe({ dialogMs });
    tick(4_000);
    expect(dialogMs).toHaveBeenCalledWith(5_000, 9_000);
    expect(gaps).toEqual([]);
  });

  it("drops a tick that crossed a hidden period", () => {
    startProbe({ wasHidden: () => true });
    tick(4_000);
    expect(gaps).toEqual([]);
  });

  it("drops a tick where the two clocks drifted apart, as they do when the machine sleeps", () => {
    startProbe();
    // performance.now() moved 4 s, Date.now() 30 s: the machine slept.
    tick(4_000, 30_000);
    // The wall clock was set back.
    tick(4_000, -60_000);
    expect(gaps).toEqual([]);
    tick(4_000);
    expect(gaps).toHaveLength(1);
  });

  it("waits for load before the first tick", () => {
    setDocument("readyState", "loading");
    startProbe();
    expect(vi.getTimerCount()).toBe(0);
    setDocument("readyState", "complete");
    window.dispatchEvent(new Event("load"));
    tick(4_000);
    expect(gaps).toHaveLength(1);
  });

  it("keeps ticking when the callback throws", () => {
    startProbe({
      onGap: () => {
        throw new Error("boom");
      },
    });
    tick(4_000);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("stops for good on stop()", () => {
    startProbe();
    probe.stop();
    expect(vi.getTimerCount()).toBe(0);
    show();
    tick(4_000);
    expect(gaps).toEqual([]);
  });

  it("runs in a top-level window", () => {
    expect(TimerGapProbe.canRun()).toBe(true);
  });
});
