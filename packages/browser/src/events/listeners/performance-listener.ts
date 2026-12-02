// The attribution build: the same metrics and values, plus what caused each.
// The SDK sends INP's (see inp-attribution.ts).
import { onCLS, onLCP, onFCP, onTTFB, onINP, type MetricWithAttribution } from "web-vitals/attribution";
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

  handleEvent = (metric: MetricWithAttribution) => {
    try {
      const fullEvent = this.buildEvent(metric);
      this.queueEvent(fullEvent);
    } catch (error) {
      handleError(error);
    }
  };

  buildEvent(metric: MetricWithAttribution) {
    const event: PerformanceEventAttributes = {
      performance_metric_name: metric.name,
      performance_metric_value: metric.value,
      performance_metric_id: metric.id,
      performance_metric_navigation_type: metric.navigationType || "",
    };
    if (metric.name === "INP") {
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
