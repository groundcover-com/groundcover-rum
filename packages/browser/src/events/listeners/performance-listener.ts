// web-vitals is bundled into dist/, one module per metric, so only what the SDK
// uses ships and no resolver has to find web-vitals' own entry points. INP comes
// from the attribution build: the same value, plus what caused it (see
// inp-attribution.ts).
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
import { inpAttribution } from "./inp-attribution";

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
      try {
        event.performance_metric_attribution = inpAttribution(metric.attribution, this.config.getPrivacy());
      } catch (error) {
        // The metric still goes, without what caused it.
        handleError(error);
      }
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
