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
