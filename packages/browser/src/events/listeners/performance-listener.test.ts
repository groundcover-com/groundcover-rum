import { beforeEach, describe, expect, it, vi } from "vitest";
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
    longAnimationFrameEntries: [
      {
        startTime: 990,
        duration: 320,
        scripts: [
          { duration: 3, invoker: "Window.requestAnimationFrame", invokerType: "user-callback" },
          {
            duration: 300.6,
            invoker: "IMG[src=https://cdn.example.com/p.png?token=hunter2].onload",
            invokerType: "event-listener",
            sourceURL: "https://app.example.com/assets/index.js",
            sourceFunctionName: "onPay",
            sourceCharPosition: 812,
          },
        ],
      },
      { startTime: 1_320, duration: 60, scripts: [{ duration: 55, invoker: "a", invokerType: "user-callback" }] },
    ],
  },
};

describe("PerformanceListener", () => {
  let addEvent: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    addEvent = vi.fn();
    const config = new ConfigManager();
    config.initialize({ appId: "app", options: { enabledEvents: ["performance"] } } as never);
    new PerformanceListener({
      config,
      eventsPool: { addEvent } as unknown as EventsPool,
      enricher: new EventEnricher(),
    }).initialize();
  });

  const sent = (): BaseEvent => addEvent.mock.calls[0]![0] as BaseEvent;

  it("sends INP with what caused it: the target, the input, its phases and its longest scripts", () => {
    reporters.INP!(inp);

    const attributes = sent().attributes!;
    expect(attributes).toMatchObject({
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
    const scripts = attributes["performance_metric_attribution.scripts"] as Array<Record<string, unknown>>;
    expect(scripts).toHaveLength(3);
    expect(scripts[0]).toMatchObject({
      "performance_metric_attribution.scripts[0].invoker_type": "event-listener",
      "performance_metric_attribution.scripts[0].source_function": "onPay",
      "performance_metric_attribution.scripts[0].source_char_position": 812,
      "performance_metric_attribution.scripts[0].duration_ms": 301,
    });
    // A URL in an invoker is redacted, as on a hang.
    expect(JSON.stringify(scripts)).not.toContain("hunter2");
  });

  it("sends INP without scripts where the browser has no Long Animation Frames", () => {
    reporters.INP!({ ...inp, attribution: { ...inp.attribution, longAnimationFrameEntries: [] } });
    expect(sent().attributes).not.toHaveProperty("performance_metric_attribution.scripts");
    expect(sent().attributes).toHaveProperty("performance_metric_attribution.input_delay_ms", 4);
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

  it("still sends INP when its attribution can't be read", () => {
    reporters.INP!({ ...inp, attribution: undefined });
    expect(sent().attributes).toMatchObject({ performance_metric_name: "INP", performance_metric_value: 312 });
  });
});
