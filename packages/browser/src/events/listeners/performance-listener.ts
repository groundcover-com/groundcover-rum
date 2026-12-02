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
import { epochMs } from "@/common/clock";
import { describeInpTarget, parseInpTarget } from "../inp/inp-target";
import { safeInvoker } from "../hangs/hang-event";

export class PerformanceListener extends BaseListener {
  initialize() {
    onCLS(this.handleEvent);
    onLCP(this.handleEvent);
    onFCP(this.handleEvent);
    onTTFB(this.handleEvent);
    onINP(this.handleEvent, { generateTarget: describeInpTarget(this.config) });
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
      // Which control on which page, when, what kind of input, where the time
      // went (waiting to start, running the handlers, drawing the next frame),
      // and the script that ran longest in it. The event itself is sent when
      // INP is reported, often later and on another page.
      const { attribution } = metric;
      const target = parseInpTarget(attribution.interactionTarget);
      const script = attribution.longestScript;
      event.performance_metric_attribution = {
        interaction_target: truncate({ text: target.selector, maxLength: 200 }),
        interaction_target_role: target.role,
        interaction_target_name: target.name,
        interaction_path: target.path,
        ...(attribution.interactionTime !== undefined
          ? { interaction_started_at: Math.round(epochMs(attribution.interactionTime)) }
          : {}),
        interaction_type: attribution.interactionType ?? "",
        input_delay_ms: Math.round(attribution.inputDelay),
        processing_duration_ms: Math.round(attribution.processingDuration),
        presentation_delay_ms: Math.round(attribution.presentationDelay),
        load_state: attribution.loadState,
        ...(script
          ? {
              longest_script: {
                invoker: safeInvoker(script.entry.invoker ?? "", this.config.getPrivacy()),
                invoker_type: script.entry.invokerType ?? "",
                source_url: script.entry.sourceURL ?? "",
                source_function: script.entry.sourceFunctionName ?? "",
                source_char_position: script.entry.sourceCharPosition ?? -1,
                duration_ms: Math.round(script.intersectingDuration),
                subpart: script.subpart,
              },
            }
          : {}),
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
