import type { INPAttribution } from "web-vitals/attribution";
import type { EffectivePrivacy } from "@groundcover/rum-core/privacy/config";
import { truncate } from "@groundcover/rum-core/common/text";
import { roundedMs, scriptSummaries } from "../hangs/hang-event";
import type { LoafEntry } from "../hangs/long-animation-frames";

// How many of the interaction's scripts are sent, longest first.
const MAX_SCRIPTS = 3;

/**
 * INP's attribution as the `performance_metric_attribution` attribute: which
 * element, what kind of input, where the time went (waiting to start, running
 * the handlers, drawing the next frame), and, where the browser has Long
 * Animation Frames, the scripts that ran longest. Script invokers can hold
 * URLs, redacted as a hang's are.
 */
export function inpAttribution(attribution: INPAttribution, privacy: EffectivePrivacy): Record<string, unknown> {
  const frames = (attribution.longAnimationFrameEntries ?? []) as unknown as LoafEntry[];
  const scripts = scriptSummaries(frames.flatMap((frame) => [...(frame.scripts ?? [])]), MAX_SCRIPTS, privacy);
  return {
    interaction_target: truncate({ text: attribution.interactionTarget ?? "", maxLength: 200 }),
    interaction_type: attribution.interactionType,
    input_delay_ms: roundedMs(attribution.inputDelay),
    processing_duration_ms: roundedMs(attribution.processingDuration),
    presentation_delay_ms: roundedMs(attribution.presentationDelay),
    load_state: attribution.loadState,
    ...(scripts.length ? { scripts } : {}),
  };
}
