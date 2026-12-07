import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigManager } from "@groundcover/rum-core/config/config-manager";
import { EventEnricher } from "@groundcover/rum-core/events/event-enricher";
import type { EventsPool } from "@groundcover/rum-core/events/events-pool";
import type { BaseEvent } from "@groundcover/rum-core/events/types";

// The callbacks the listener hands web-vitals, so a test reports a metric as
// web-vitals would.
const reporters = vi.hoisted(() => ({} as Record<string, (metric: unknown) => void>));
const register = vi.hoisted(() => (name: string) => (callback: (metric: unknown) => void) => {
  reporters[name] = callback;
});
vi.mock("web-vitals/onCLS.js", () => ({ onCLS: register("CLS") }));
vi.mock("web-vitals/onLCP.js", () => ({ onLCP: register("LCP") }));
vi.mock("web-vitals/onFCP.js", () => ({ onFCP: register("FCP") }));
vi.mock("web-vitals/onTTFB.js", () => ({ onTTFB: register("TTFB") }));
vi.mock("web-vitals/attribution/onINP.js", () => ({ onINP: register("INP") }));

import { PerformanceListener } from "./performance-listener";

const inp = {
  name: "INP",
  value: 312,
  id: "v4-inp",
  navigationType: "navigate",
  attribution: {
    interactionTarget: "html>body>div#root>button#slow-click",
    interactionType: "pointer",
    interactionTime: 1_000,
    nextPaintTime: 1_312,
    inputDelay: 4.4,
    processingDuration: 301.2,
    presentationDelay: 6.4,
    loadState: "complete",
    processedEventEntries: [],
  },
};

describe("PerformanceListener", () => {
  let addEvent: ReturnType<typeof vi.fn>;
  let listener: PerformanceListener;

  beforeEach(() => {
    addEvent = vi.fn();
    const config = new ConfigManager();
    config.initialize({ appId: "app", options: { enabledEvents: ["performance"] } } as never);
    listener = new PerformanceListener({
      config,
      eventsPool: { addEvent } as unknown as EventsPool,
      enricher: new EventEnricher(),
    });
    listener.initialize();
  });

  afterEach(() => {
    listener.destroy();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
    history.replaceState(null, "", "/");
  });

  const sent = (): BaseEvent => addEvent.mock.calls[0]![0] as BaseEvent;

  it("sends INP with what caused it: the target, the input and its phases", () => {
    reporters.INP!(inp);

    expect(sent().attributes).toMatchObject({
      performance_metric_name: "INP",
      performance_metric_value: 312,
      performance_metric_id: "v4-inp",
      performance_metric_navigation_type: "navigate",
      // Flattened on the wire, as every nested attribute is.
      "performance_metric_attribution.interaction_target": "html>body>div#root>button#slow-click",
      "performance_metric_attribution.interaction_type": "pointer",
      "performance_metric_attribution.input_delay_ms": 4,
      "performance_metric_attribution.processing_duration_ms": 301,
      "performance_metric_attribution.presentation_delay_ms": 6,
      "performance_metric_attribution.load_state": "complete",
    });
  });

  it("sends the control and page of the input, not of the moment INP is reported", () => {
    history.replaceState(null, "", "/logs");
    document.body.innerHTML = `<a href="/traces" class="nav-link"><span>Traces</span></a>`;
    const pointerdown = new Event("pointerdown", { bubbles: true });
    document.querySelector("span")!.dispatchEvent(pointerdown);
    // The click navigates and the link leaves the page before INP is reported.
    history.pushState(null, "", "/traces");
    document.body.innerHTML = "";

    reporters.INP!({ ...inp, attribution: { ...inp.attribution, interactionTime: pointerdown.timeStamp } });

    expect(sent().attributes).toMatchObject({
      "performance_metric_attribution.interaction_target": "a.nav-link",
      "performance_metric_attribution.interaction_target_role": "link",
      "performance_metric_attribution.interaction_target_name": "Traces",
      "performance_metric_attribution.interaction_path": "/logs",
    });
  });

  it("falls back to web-vitals' selector for an input from before the SDK started", () => {
    reporters.INP!(inp);

    expect(sent().attributes).toMatchObject({
      "performance_metric_attribution.interaction_target": "html>body>div#root>button#slow-click",
      "performance_metric_attribution.interaction_target_role": "",
      "performance_metric_attribution.interaction_path": "",
    });
  });

  it("sends when the interaction started, as ms since the epoch", () => {
    vi.spyOn(performance, "now").mockReturnValue(61_000);
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_060_000);

    reporters.INP!(inp);

    // Started at 1 000 on the page's clock, 60 s before now.
    expect(sent().attributes!["performance_metric_attribution.interaction_started_at"]).toBe(1_700_000_000_000);
  });

  it("sends when the interaction started by the wall clock at the input, though the clocks drift before INP is reported", () => {
    const performanceNow = vi.spyOn(performance, "now").mockReturnValue(1_000);
    const dateNow = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    document.body.innerHTML = `<button id="save">Save</button>`;
    const pointerdown = new Event("pointerdown", { bubbles: true });
    Object.defineProperty(pointerdown, "timeStamp", { value: 1_000 });
    document.querySelector("button")!.dispatchEvent(pointerdown);
    // The machine slept for 2 minutes: the performance clock stood still.
    performanceNow.mockReturnValue(61_000);
    dateNow.mockReturnValue(1_700_000_180_000);

    reporters.INP!(inp);

    expect(sent().attributes!["performance_metric_attribution.interaction_started_at"]).toBe(1_700_000_000_000);
  });

  it("sends the script that ran longest in the interaction, its URLs redacted", () => {
    reporters.INP!({
      ...inp,
      attribution: {
        ...inp.attribution,
        longestScript: {
          entry: {
            invoker: "IMG[src=https://cdn.example.com/a.png?token=abc].onload",
            invokerType: "event-listener",
            sourceURL: "https://app.example.com/assets/index.js?token=xyz",
            sourceFunctionName: "onLoad",
            sourceCharPosition: 1234,
          },
          subpart: "processing-duration",
          intersectingDuration: 280.6,
        },
      },
    });

    const attributes = sent().attributes!;
    expect(attributes).toMatchObject({
      "performance_metric_attribution.longest_script.invoker_type": "event-listener",
      "performance_metric_attribution.longest_script.source_function": "onLoad",
      "performance_metric_attribution.longest_script.source_char_position": 1234,
      "performance_metric_attribution.longest_script.duration_ms": 281,
      "performance_metric_attribution.longest_script.subpart": "processing-duration",
    });
    expect(attributes["performance_metric_attribution.longest_script.invoker"]).not.toContain("abc");
    expect(attributes["performance_metric_attribution.longest_script.source_url"]).toMatch(
      /^https:\/\/app\.example\.com\/assets\/index\.js\?token=(?!xyz)/
    );
  });

  it("leaves out what web-vitals didn't measure", () => {
    reporters.INP!({ ...inp, attribution: { ...inp.attribution, interactionTime: undefined, interactionType: undefined } });

    const keys = Object.keys(sent().attributes!);
    expect(keys).not.toContain("performance_metric_attribution.interaction_started_at");
    expect(keys.some((key) => key.includes("longest_script"))).toBe(false);
    expect(sent().attributes!["performance_metric_attribution.interaction_type"]).toBe("");
  });

  it("caps a long INP target selector at 200 characters", () => {
    reporters.INP!({ ...inp, attribution: { ...inp.attribution, interactionTarget: "div>".repeat(100) + "button" } });
    const target = sent().attributes!["performance_metric_attribution.interaction_target"] as string;
    expect(target.length).toBeLessThanOrEqual(200);
  });

  it("keeps the other metrics' shape as it was", () => {
    reporters.LCP!({
      name: "LCP",
      value: 1_200,
      id: "v4-lcp",
      navigationType: "navigate",
      attribution: { element: "html>body>img", url: "https://app.example.com/hero.png" },
    });
    expect(sent().attributes).toEqual({
      performance_metric_name: "LCP",
      performance_metric_value: 1_200,
      performance_metric_id: "v4-lcp",
      performance_metric_navigation_type: "navigate",
    });
  });
});
