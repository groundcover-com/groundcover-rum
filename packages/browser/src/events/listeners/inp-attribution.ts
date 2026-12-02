import type { INPAttribution } from "web-vitals/attribution";
import { truncate } from "@groundcover/rum-core/common/text";
import { roundedMs } from "../hangs/hang-event";

/**
 * INP's attribution as the `performance_metric_attribution` attribute: which
 * element, what kind of input, and where the time went (waiting to start,
 * running the handlers, drawing the next frame).
 */
export function inpAttribution(attribution: INPAttribution): Record<string, unknown> {
  return {
    interaction_target: truncate({ text: attribution.interactionTarget, maxLength: 200 }),
    interaction_type: attribution.interactionType,
    input_delay_ms: roundedMs(attribution.inputDelay),
    processing_duration_ms: roundedMs(attribution.processingDuration),
    presentation_delay_ms: roundedMs(attribution.presentationDelay),
    load_state: attribution.loadState,
  };
}
