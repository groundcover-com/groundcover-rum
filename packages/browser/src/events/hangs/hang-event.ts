import { redactUrl } from "@groundcover/rum-core/privacy/redaction";
import type { EffectivePrivacy } from "@groundcover/rum-core/privacy/config";
import type { ErrorEventAttributes } from "@groundcover/rum-core/events/types";
import { truncate } from "@groundcover/rum-core/common/text";
import type { LoafScript } from "./long-animation-frames";
import type { ScriptPosition } from "./script-positions";

// A hang is sent as an `exception`, like the React Native SDK's: a frozen page
// is an error the user lived through, so it lands in the same views and
// groups by the same rules. `AppHang` is the error type on every platform.
export const APP_HANG = "AppHang";

// How many of a frame's scripts go in the metadata, longest first.
const MAX_SCRIPTS = 5;
const MAX_INVOKER_CHARS = 300;
const MAX_ROUTE_CHARS = 200;
const MAX_FUNCTION_CHARS = 200;

export type HangDetector = "long-animation-frame" | "timer-gap";

/** One hang, as a detector measured it. */
export interface HangReport {
  detector: HangDetector;
  /** When the main thread stopped, ms since the epoch. */
  startedAtMs: number;
  /** How long the app's code kept it busy: pauses in dialogs are left out. */
  blockedMs: number;
  /** Long Animation Frames: the whole frame, its pauses, and the part past 50 ms per task. */
  frameDurationMs?: number;
  pausedMs?: number;
  blockingDurationMs?: number;
  /** Long Animation Frames: the scripts the frame ran, and the one it's credited to. */
  scripts?: ReadonlyArray<LoafScript>;
  heaviest?: LoafScript;
  /** The timer probe: how finely it measures. */
  precisionMs?: number;
}

export const hangMessage = (blockedMs: number): string =>
  `Main thread blocked for ${Math.round(blockedMs)}ms`;

/**
 * Group by duration BUCKET, not exact milliseconds, or every hang is its own
 * issue and the pattern (this page freezes for about 5 s) never shows. The
 * React Native SDK's buckets.
 */
export function bucketDuration(durationMs: number): string {
  if (durationMs < 1_000) return "<1s";
  if (durationMs >= 30_000) return "30s+";
  return `${Math.floor(durationMs / 1_000)}s`;
}

/**
 * The page's route for grouping: the path, or a `#/...` route, with every path
 * segment that holds a digit replaced by `#`, so `/orders/1234` and
 * `/orders/5678` are one route. No query string.
 */
export function routeOf(location: { pathname?: string; hash?: string } | undefined): string {
  try {
    const hash = location?.hash ?? "";
    const raw = hash.startsWith("#/") ? hash.slice(1) : location?.pathname || "/";
    const path = raw.split("?")[0]!;
    const route = path
      .split("/")
      .map((segment) => (/\d/.test(segment) ? "#" : segment))
      .join("/");
    return truncate({ text: route || "/", maxLength: MAX_ROUTE_CHARS });
  } catch {
    return "/";
  }
}

const URL_IN_TEXT = /\b(?:https?|wss?):\/\/[^\s\])"'<>]*/gi;
const INLINE_DATA = /\b(?:data|blob):[^\s\])"'<>]*/gi;

/**
 * An invoker as safe to send. It can hold a URL (`IMG[src=https://...].onload`,
 * a script's address): query strings are redacted as the page URL's are, and
 * the content of a data: or blob: URL is dropped.
 */
export function safeInvoker(invoker: string, privacy: EffectivePrivacy): string {
  const urlOpts = { sensitiveKeys: privacy.sensitiveKeys, redact: privacy.redact, kind: "query" as const };
  let text = invoker.replace(INLINE_DATA, (match) => `${match.slice(0, match.indexOf(":") + 1)}…`);
  if (privacy.shouldMaskNetworkQueryParams) {
    text = text.replace(URL_IN_TEXT, (match) => redactUrl(match, urlOpts));
  }
  return truncate({ text, maxLength: MAX_INVOKER_CHARS });
}

function functionNameOf(script: LoafScript): string {
  return truncate({ text: script.sourceFunctionName || "anonymous", maxLength: MAX_FUNCTION_CHARS });
}

const roundedMs = (value: number | undefined): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? Math.round(value) : undefined;

/** The `exception` attributes of a hang. */
export function hangAttributes(
  report: HangReport,
  context: { route: string; privacy: EffectivePrivacy; position: ScriptPosition | null }
): ErrorEventAttributes {
  const { heaviest } = report;
  const blocked = Math.round(report.blockedMs);
  const fingerprint =
    report.detector === "timer-gap"
      ? `${APP_HANG}:timer:${context.route}:${bucketDuration(blocked)}`
      : heaviest
        ? `${APP_HANG}:${heaviest.invokerType || "unknown"}:${context.route}:${functionNameOf(heaviest)}`
        : // A frame with no script: style, layout or paint took the time.
          `${APP_HANG}:rendering:${context.route}:${bucketDuration(blocked)}`;

  const metadata: Record<string, unknown> = {
    detector: report.detector,
    hang_duration_ms: blocked,
    hang_started_at: Math.round(report.startedAtMs),
    // Detected only once the thread is free again: a page that never came
    // back is a PageCrash, found on the next load.
    recovered: true,
  };
  if (report.detector === "timer-gap") {
    metadata.precision_ms = report.precisionMs;
  } else {
    metadata.frame_duration_ms = roundedMs(report.frameDurationMs);
    metadata.paused_ms = roundedMs(report.pausedMs) ?? 0;
    metadata.blocking_duration_ms = roundedMs(report.blockingDurationMs);
    metadata.position = context.position?.source ?? "none";
    metadata.scripts = [...(report.scripts ?? [])]
      .sort((a, b) => (b.duration ?? 0) - (a.duration ?? 0))
      .slice(0, MAX_SCRIPTS)
      .map((script) => ({
        invoker: safeInvoker(script.invoker ?? "", context.privacy),
        invoker_type: script.invokerType ?? "",
        source_url: script.sourceURL ?? "",
        source_function: script.sourceFunctionName ?? "",
        source_char_position: script.sourceCharPosition ?? -1,
        duration_ms: roundedMs(script.duration) ?? 0,
        paused_ms: roundedMs(script.pauseDuration) ?? 0,
        forced_style_and_layout_ms: roundedMs(script.forcedStyleAndLayoutDuration) ?? 0,
      }));
  }

  return {
    error_type: APP_HANG,
    error_message: hangMessage(blocked),
    // One frame: the function the browser called. The frame's other scripts
    // ran beside it, not under it, so they aren't a call stack.
    error_stacktrace: heaviest?.sourceURL
      ? [
          {
            filename: heaviest.sourceURL,
            function: functionNameOf(heaviest),
            lineno: context.position?.lineno ?? 0,
            colno: context.position?.colno ?? 0,
          },
        ]
      : [],
    error_fingerprint: fingerprint,
    // The user couldn't use the page: nothing handled it.
    error_handled: false,
    error_metadata: metadata,
  };
}
