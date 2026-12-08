import { redactUrl } from "@groundcover/rum-core/privacy/redaction";
import type { EffectivePrivacy } from "@groundcover/rum-core/privacy/config";
import type { ErrorEventAttributes } from "@groundcover/rum-core/events/types";
import { truncate } from "@groundcover/rum-core/common/text";
import { APP_HANG, bucketDuration } from "@groundcover/rum-core/events/errors/hang";
import type { LoafScript } from "./long-animation-frames";
import type { ScriptPosition } from "./script-positions";

// A hang is sent as an `exception`, like the React Native SDK's: a frozen page
// is an error the user lived through, so it lands in the same views.
// `AppHang` is the error type on every platform, and the duration buckets are
// the React Native SDK's too.
//
// Every hang carries the same message and the same fingerprint, so a view that
// lists exceptions by those shows the app's hangs as one, with its count and
// the people it reached. A message with the duration in it (the React Native
// SDK's) made each hang its own row. What tells hangs apart is in the
// metadata: the kind, the cause, the route and the duration.

/** The message of every hang. */
export const HANG_MESSAGE = "Page stopped responding";

// How many of a frame's scripts go in the metadata, longest first.
const MAX_SCRIPTS = 5;
const MAX_INVOKER_CHARS = 300;
const MAX_ROUTE_CHARS = 200;
const MAX_FUNCTION_CHARS = 200;
// A script is credited with a hang when it ran for at least this much of it.
// Under that, naming it would blame a handler that took 20 ms for seconds
// spent elsewhere in the frame.
const CREDIT_SHARE = 0.5;
// Invoker types whose invoker is a fixed name (`TimerHandler:setTimeout`,
// `Response.json.then`), not an element or a script's URL, so it can group.
const NAMED_INVOKER_TYPES = new Set(["user-callback", "resolve-promise", "reject-promise"]);

export type HangDetector = "long-animation-frame" | "timer-gap";

/**
 * What the user sat through. `blocked`: the main thread was busy, so the page
 * neither drew nor answered input. `slow-frame`: a frame took that long to
 * reach the screen while the thread was mostly idle (a page waiting for its
 * stylesheets, say), so the page looked frozen though its code wasn't
 * running. Only Long Animation Frames can tell the two apart.
 */
export type HangKind = "blocked" | "slow-frame";

/** What a hang is put down to. `script`: the one credited, the event's stack frame. */
export type HangCause = "script" | "rendering" | "unattributed" | "slow-frame" | "timer";

/** One hang, as a detector measured it. */
export interface HangReport {
  detector: HangDetector;
  kind: HangKind;
  /** When the main thread stopped, or the slow frame began, ms since the epoch. */
  startedAtMs: number;
  /**
   * How long it lasted, pauses in dialogs left out: the time the app's code
   * kept the thread busy, or for a slow frame the whole frame.
   */
  blockedMs: number;
  /** Long Animation Frames: the whole frame, its pauses, the part past 50 ms per task, and its rendering. */
  frameDurationMs?: number;
  pausedMs?: number;
  blockingDurationMs?: number;
  renderMs?: number;
  /** Long Animation Frames: the scripts the frame ran, and the one that ran longest. */
  scripts?: ReadonlyArray<LoafScript>;
  heaviest?: LoafScript;
  /** The timer probe: how finely it measures. */
  precisionMs?: number;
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
 * A script's invoker or URL as safe to send. Either can hold a URL
 * (`IMG[src=https://...].onload`, a script's address): query strings are
 * redacted as the page URL's are, and the content of a data: or blob: URL is
 * dropped. (A hang's stack frame keeps the script's URL as is, as an
 * exception's frames do, for source maps.)
 */
export function safeScriptText(invoker: string, privacy: EffectivePrivacy): string {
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

const roundedMs = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? Math.round(value) : undefined;

const finiteMs = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** The script a hang is credited to: the one that ran longest, when it ran for at least half of the hang. */
export function creditedScript(report: HangReport): LoafScript | undefined {
  const { heaviest } = report;
  // A slow frame is nobody's code running.
  if (!heaviest || report.kind === "slow-frame") return undefined;
  const ran = finiteMs(heaviest.duration) - finiteMs(heaviest.pauseDuration);
  return ran >= report.blockedMs * CREDIT_SHARE ? heaviest : undefined;
}

// What a credited script groups by: its function, or for an anonymous
// callback what the browser says called it, which tells one timer or promise
// callback from another's kind where "anonymous" tells nothing.
function groupNameOf(script: LoafScript, privacy: EffectivePrivacy): string {
  if (!script.sourceFunctionName && script.invoker && NAMED_INVOKER_TYPES.has(script.invokerType ?? "")) {
    return truncate({ text: safeScriptText(script.invoker, privacy), maxLength: MAX_FUNCTION_CHARS });
  }
  return functionNameOf(script);
}

/** What the hang is put down to. */
export function hangCause(report: HangReport): HangCause {
  if (report.detector === "timer-gap") return "timer";
  if (report.kind === "slow-frame") return "slow-frame";
  if (creditedScript(report)) return "script";
  // No script to credit. With no script at all, or rendering for half of it:
  // style, layout or paint took the time. Otherwise the browser didn't say.
  const rendering = !report.scripts?.length || finiteMs(report.renderMs) >= report.blockedMs * CREDIT_SHARE;
  return rendering ? "rendering" : "unattributed";
}

/**
 * Which hangs are the same hang happening again, for the limiter: the cause
 * on the route, with the credited script's caller and function, or the
 * duration where there's no script. Not sent: every hang's fingerprint is
 * the same.
 */
export function hangGroup(report: HangReport, context: { route: string; privacy: EffectivePrivacy }): string {
  const credited = creditedScript(report);
  return credited
    ? `${credited.invokerType || "unknown"}:${context.route}:${groupNameOf(credited, context.privacy)}`
    : `${hangCause(report)}:${context.route}:${bucketDuration(Math.round(report.blockedMs))}`;
}

/** The `exception` attributes of a hang. */
export function hangAttributes(
  report: HangReport,
  context: { route: string; privacy: EffectivePrivacy; position: ScriptPosition | null; skipped?: number }
): ErrorEventAttributes {
  const credited = creditedScript(report);
  const blocked = Math.round(report.blockedMs);

  const metadata: Record<string, unknown> = {
    detector: report.detector,
    kind: report.kind,
    cause: hangCause(report),
    route: context.route,
    hang_duration_ms: blocked,
    hang_started_at: Math.round(report.startedAtMs),
    // Detected only once the thread is free again: a page that never came
    // back is a PageCrash, found on the next load.
    recovered: true,
  };
  // Hangs of this group that weren't sent since the last one that was.
  if (context.skipped) metadata.skipped_hangs = context.skipped;
  if (report.detector === "timer-gap") {
    metadata.precision_ms = report.precisionMs;
  } else {
    metadata.frame_duration_ms = roundedMs(report.frameDurationMs);
    metadata.paused_ms = roundedMs(report.pausedMs) ?? 0;
    metadata.blocking_duration_ms = roundedMs(report.blockingDurationMs);
    metadata.render_duration_ms = roundedMs(report.renderMs) ?? 0;
    metadata.position = context.position?.source ?? "none";
    if (credited) {
      // The credited script, as hangs used to group by it: to filter and count by.
      metadata.script_invoker_type = credited.invokerType || "unknown";
      metadata.script_function = groupNameOf(credited, context.privacy);
    }
    // The longest few, longest first. Invokers and URLs: redacted as the page URL's are.
    metadata.scripts = [...(report.scripts ?? [])]
      .sort((a, b) => (b.duration ?? 0) - (a.duration ?? 0))
      .slice(0, MAX_SCRIPTS)
      .map((script) => ({
        invoker: safeScriptText(script.invoker ?? "", context.privacy),
        invoker_type: script.invokerType ?? "",
        source_url: safeScriptText(script.sourceURL ?? "", context.privacy),
        source_function: script.sourceFunctionName ?? "",
        source_char_position: script.sourceCharPosition ?? -1,
        duration_ms: roundedMs(script.duration) ?? 0,
        paused_ms: roundedMs(script.pauseDuration) ?? 0,
        forced_style_and_layout_ms: roundedMs(script.forcedStyleAndLayoutDuration) ?? 0,
      }));
  }

  return {
    error_type: APP_HANG,
    error_message: HANG_MESSAGE,
    // One frame: the function the browser called, when the hang is its
    // doing. The frame's other scripts ran beside it, not under it, so they
    // aren't a call stack.
    error_stacktrace: credited?.sourceURL
      ? [
          {
            filename: credited.sourceURL,
            function: functionNameOf(credited),
            lineno: context.position?.lineno ?? 0,
            colno: context.position?.colno ?? 0,
          },
        ]
      : [],
    error_fingerprint: APP_HANG,
    // The user couldn't use the page: nothing handled it.
    error_handled: false,
    error_metadata: metadata,
  };
}
