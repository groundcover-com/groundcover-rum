import type { INPAttribution } from "web-vitals/attribution";
import type { EffectivePrivacy } from "@groundcover/rum-core/privacy/config";
import { truncate } from "@groundcover/rum-core/common/text";
import { safeInvoker } from "../hangs/hang-event";
import type { LoafEntry, LoafScript } from "../hangs/long-animation-frames";

// How many of the interaction's scripts are sent, longest first.
const MAX_SCRIPTS = 3;

const rounded = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? Math.round(value) : undefined;

/**
 * INP's attribution as the `performance_metric_attribution` attribute: which
 * element, what kind of input, where the time went (waiting to start, running
 * the handlers, drawing the next frame), and, where the browser has Long
 * Animation Frames, the scripts that ran longest. Script invokers can hold
 * URLs, redacted as a hang's are.
 */
export function inpAttribution(attribution: INPAttribution, privacy: EffectivePrivacy): Record<string, unknown> {
  const frames = (attribution.longAnimationFrameEntries ?? []) as unknown as LoafEntry[];
  const scripts = frames
    .flatMap((frame) => [...(frame.scripts ?? [])])
    .sort((a: LoafScript, b: LoafScript) => (b.duration ?? 0) - (a.duration ?? 0))
    .slice(0, MAX_SCRIPTS)
    .map((script) => ({
      invoker: safeInvoker(script.invoker ?? "", privacy),
      invoker_type: script.invokerType ?? "",
      source_url: script.sourceURL ?? "",
      source_function: script.sourceFunctionName ?? "",
      source_char_position: script.sourceCharPosition ?? -1,
      duration_ms: rounded(script.duration) ?? 0,
    }));
  return {
    interaction_target: truncate({ text: attribution.interactionTarget ?? "", maxLength: 200 }),
    interaction_type: attribution.interactionType,
    input_delay_ms: rounded(attribution.inputDelay),
    processing_duration_ms: rounded(attribution.processingDuration),
    presentation_delay_ms: rounded(attribution.presentationDelay),
    load_state: attribution.loadState,
    ...(scripts.length ? { scripts } : {}),
  };
}
