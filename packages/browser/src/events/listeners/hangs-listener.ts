import { BaseListener } from "@groundcover/rum-core/events/listeners/base-listener";
import { handleError } from "@groundcover/rum-core/common/error-handler";
import { msToNs } from "@groundcover/rum-core/common/global";
import { isIgnoredError } from "@groundcover/rum-core/events/errors/ignore-errors";
import { APP_HANG, hangMessage } from "@groundcover/rum-core/events/errors/hang";
import type { EnrichedEvent } from "@groundcover/rum-core/events/types";
import type { ListenerDeps } from "@groundcover/rum-core/events/listeners/base-listener";
import type { SDKOptions } from "../../config/types";
import { resolveHangThresholdMs } from "../hangs/hang-threshold";
import {
  blockedMs,
  heaviestScript,
  observeLongAnimationFrames,
  pausedMs,
  type LoafEntry,
} from "../hangs/long-animation-frames";
import { positionFromEntry, ScriptPositions, type ScriptPosition } from "../hangs/script-positions";
import { hangAttributes, routeOf, type HangReport } from "../hangs/hang-event";
import { DialogPauses } from "../hangs/dialog-pauses";
import { PROBE_INTERVAL_MS, PROBE_PRECISION_MS, TimerGapProbe, type TimerGap } from "../hangs/timer-gap-probe";

/** No more than this many hangs per session: a page that hangs on every click says so in ten. */
export const MAX_HANGS_PER_SESSION = 10;
/** How long a hang waits for its position before it's sent without one. */
export const POSITION_WAIT_MS = 3_000;
/**
 * Longer than this isn't a hang anyone waited out: the browser offers to close
 * a page frozen that long, and a gap that long is far more often a machine
 * that slept with both clocks running (Windows), which the probe can't tell.
 */
export const MAX_HANG_MS = 120_000;

export interface HangsListenerOptions {
  /** How many hangs this session can still send. */
  hangsLeft: () => number;
  /** Uses one of them; false when none is left. */
  takeHang: () => boolean;
  /** Whether the page wasn't visible at any time from `start` to `end` (performance.now() ms). */
  wasHidden: (start: number, end: number) => boolean;
}

// Main-thread hangs, sent as `AppHang` exceptions. Where the browser has Long
// Animation Frames (Chrome, Edge), each frame whose code kept the thread
// busy for at least `options.hangThresholdMs` is one hang, credited to the
// script that ran longest in it. Elsewhere (Safari, Firefox) a 1-second timer
// probe measures how late it runs instead: the same event, with no script.
//
// The probe rests while nobody is there (`rest()`, after the session's idle
// timeout) and once the session has sent all its hangs, and starts again on
// `wake()`: the user is back, maybe in a new session.
export class HangsListener extends BaseListener {
  private readonly options: HangsListenerOptions;
  private readonly positions = new ScriptPositions();
  private readonly dialogs = new DialogPauses();
  // Hangs waiting for their position: each sends itself, with what it has, when called.
  private readonly pending = new Set<(position: ScriptPosition | null) => void>();
  private stopObserving: (() => void) | null = null;
  private probe: TimerGapProbe | null = null;
  private resting = false;
  private active = false;

  constructor(deps: ListenerDeps, options: HangsListenerOptions) {
    super(deps);
    this.options = options;
  }

  initialize(): void {
    this.active = true;
    this.dialogs.start();
    this.stopObserving = observeLongAnimationFrames((entries) => {
      for (const entry of entries) this.handleEvent(entry);
    });
    if (!this.stopObserving && TimerGapProbe.canRun()) {
      this.probe = new TimerGapProbe({ onGap: this.handleTimerGap });
      this.resting = true;
      this.wake();
    }
  }

  destroy(): void {
    this.active = false;
    this.stopObserving?.();
    this.stopObserving = null;
    this.probe?.stop();
    this.probe = null;
    this.dialogs.stop();
    // Inactive: each one only clears its timer.
    for (const settle of [...this.pending]) settle(null);
  }

  /** Nobody has been here for the session's idle timeout: the probe stops. */
  rest(): void {
    this.resting = true;
    this.probe?.stop();
  }

  /** The user is here: the probe starts again, if the session can still send a hang. */
  wake(): void {
    if (!this.active || !this.probe || !this.resting) return;
    try {
      if (this.options.hangsLeft() <= 0) return;
      this.resting = false;
      this.probe.start();
    } catch (error) {
      handleError(error);
    }
  }

  /** A long animation frame. */
  handleEvent(entry: LoafEntry): void {
    if (!this.active) return;
    try {
      // Most frames are far under the threshold: nothing else to work out.
      const threshold = this.thresholdMs();
      if (!(entry.duration >= threshold)) return;
      const end = entry.startTime + entry.duration;
      // Time in alert() and the like isn't the app hanging. The frame should
      // count it, but not every Chrome build does, so the SDK's own record of
      // open dialogs counts too.
      const dialogMs = this.dialogs.overlapMs(entry.startTime, end);
      const paused = pausedMs(entry);
      const blocked = blockedMs(entry, dialogMs, paused);
      if (!this.isHang(blocked, threshold, entry.startTime, end)) return;
      this.report({
        detector: "long-animation-frame",
        startedAtMs: epochMs(entry.startTime),
        blockedMs: blocked,
        frameDurationMs: entry.duration,
        pausedMs: Math.max(paused, dialogMs),
        blockingDurationMs: entry.blockingDuration,
        scripts: entry.scripts,
        heaviest: heaviestScript(entry),
      });
    } catch (error) {
      handleError(error);
    }
  }

  /** A tick of the timer probe that ran late. */
  handleTimerGap = (gap: TimerGap): void => {
    if (!this.active) return;
    try {
      // A dialog open for part of the gap is the user reading it.
      const blocked = gap.lateMs - this.dialogs.overlapMs(gap.dueAtMs, gap.ranAtMs);
      // The probe can't measure under its interval, so a lower threshold acts
      // as that. The block began no earlier than the tick was scheduled.
      const threshold = Math.max(this.thresholdMs(), PROBE_PRECISION_MS);
      if (!this.isHang(blocked, threshold, gap.dueAtMs - PROBE_INTERVAL_MS, gap.ranAtMs)) return;
      this.report({
        detector: "timer-gap",
        startedAtMs: epochMs(gap.dueAtMs),
        blockedMs: blocked,
        precisionMs: PROBE_PRECISION_MS,
      });
    } catch (error) {
      handleError(error);
    }
  };

  /**
   * Sends the hangs still waiting for their position, without one. Called
   * before the SDK's last send as the page is hidden or left, and before the
   * session changes.
   */
  flushPending(): void {
    for (const settle of [...this.pending]) settle(null);
  }

  private thresholdMs(): number {
    const options = this.config.getConfig()?.options as Partial<SDKOptions> | undefined;
    return resolveHangThresholdMs(options?.hangThresholdMs);
  }

  // The one rule for both detectors. Work a background tab did isn't a hang
  // anyone saw.
  private isHang(blocked: number, threshold: number, start: number, end: number): boolean {
    return blocked >= threshold && blocked <= MAX_HANG_MS && !this.options.wasHidden(start, end);
  }

  private report(report: HangReport): void {
    const message = hangMessage(report.blockedMs);
    if (isIgnoredError({ type: APP_HANG, message }, this.config.getConfig()?.options?.errors?.ignore)) {
      this.logger.log("[hangs-listener] left out by options.errors.ignore");
      return;
    }
    if (!this.options.takeHang()) {
      this.logger.log("[hangs-listener] session cap reached");
      return;
    }
    // That was the session's last: the probe has nothing more to send.
    if (this.options.hangsLeft() <= 0) this.rest();
    // The page's route now, not when the position arrives: the hang happened here.
    const route = routeOf(globalThis.location);
    const script = report.heaviest;
    const immediate = script ? positionFromEntry(script) : null;
    if (!script || immediate || !this.positions.canRead(script)) {
      this.queueEvent(this.buildEvent(report, route, immediate));
      return;
    }

    const timer = setTimeout(() => settle(null), POSITION_WAIT_MS);
    const settle = (position: ScriptPosition | null): void => {
      if (!this.pending.delete(settle)) return;
      clearTimeout(timer);
      if (!this.active) return;
      try {
        this.queueEvent(this.buildEvent(report, route, position));
      } catch (error) {
        handleError(error);
      }
    };
    this.pending.add(settle);
    void this.positions.lookup(script).then(settle, () => settle(null));
  }

  buildEvent(report: HangReport, route: string, position: ScriptPosition | null): EnrichedEvent {
    return this.enricher.enrich({
      type: "exception",
      // When the thread stopped, not when it was seen: a hang is known only
      // after it ends, after the input it held up.
      timestamp: msToNs(report.startedAtMs),
      attributes: hangAttributes(report, { route, privacy: this.config.getPrivacy(), position }),
      // No `dedup`: each hang is its own occurrence, with its own duration.
    });
  }

  queueEvent(event: EnrichedEvent): void {
    try {
      this.eventsPool.addEvent(event);
    } catch (error) {
      handleError(error);
    }
  }
}

// A performance-timeline time as ms since the epoch, from the wall clock now.
// `timeOrigin + time` would fall behind by every second the machine has slept
// since the page loaded: the performance clock stops in sleep on most systems.
function epochMs(time: number): number {
  return Date.now() - (performance.now() - time);
}
