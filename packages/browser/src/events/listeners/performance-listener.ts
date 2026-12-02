// web-vitals is bundled into dist/, one module per metric, so only what the SDK
// uses ships and no resolver has to find web-vitals' own entry points. INP comes
// from the attribution build: the same value, plus what caused it.
import { onCLS } from "web-vitals/onCLS.js";
import { onFCP } from "web-vitals/onFCP.js";
import { onLCP } from "web-vitals/onLCP.js";
import { onTTFB } from "web-vitals/onTTFB.js";
import { onINP } from "web-vitals/attribution/onINP.js";
import type { Metric, INPMetricWithAttribution } from "web-vitals";
import { BaseListener } from "@groundcover/rum-core/events/listeners/base-listener";
import { PerformanceEventAttributes } from "@groundcover/rum-core/events/types";
import { BaseEvent } from "@groundcover/rum-core/events/types";
import { handleError } from "@groundcover/rum-core/common/error-handler";
import { truncate } from "@groundcover/rum-core/common/text";

export class PerformanceListener extends BaseListener {
  initialize() {
    onCLS(this.handleEvent);
    onLCP(this.handleEvent);
    onFCP(this.handleEvent);
    onTTFB(this.handleEvent);
    onINP(this.handleEvent);
  }

  destroy() {
  }

  handleEvent = (metric: Metric | INPMetricWithAttribution) => {
    try {
      const fullEvent = this.buildEvent(metric);
      this.queueEvent(fullEvent);
    } catch (error) {
      handleError(error);
    }
  };

  buildEvent(metric: Metric | INPMetricWithAttribution) {
    const event: PerformanceEventAttributes = {
      performance_metric_name: metric.name,
      performance_metric_value: metric.value,
      performance_metric_id: metric.id,
      performance_metric_navigation_type: metric.navigationType || "",
    };
    if (metric.name === "INP" && "attribution" in metric) {
      // Which element, what kind of input, and where the time went (waiting
      // to start, running the handlers, drawing the next frame).
      const { attribution } = metric;
      event.performance_metric_attribution = {
        interaction_target: truncate({ text: attribution.interactionTarget, maxLength: 200 }),
        interaction_type: attribution.interactionType,
        input_delay_ms: Math.round(attribution.inputDelay),
        processing_duration_ms: Math.round(attribution.processingDuration),
        presentation_delay_ms: Math.round(attribution.presentationDelay),
        load_state: attribution.loadState,
      };
    }

    return this.enricher.enrich({
      type: "performance",
      attributes: event,
    });
  }

  queueEvent(event: BaseEvent) {
    try {
      this.logger.log("[performance-listener.queueEvent] called");

      if (event) {
        this.eventsPool.addEvent(event);
      }
    } catch (error) {
      handleError(error);
    }
  }
}
