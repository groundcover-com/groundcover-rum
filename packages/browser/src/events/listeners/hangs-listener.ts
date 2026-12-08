import { BaseListener } from "@groundcover/rum-core/events/listeners/base-listener";
import { handleError } from "@groundcover/rum-core/common/error-handler";
import { msToNs } from "@groundcover/rum-core/common/global";
import { isIgnoredError } from "@groundcover/rum-core/events/errors/ignore-errors";
import { APP_HANG } from "@groundcover/rum-core/events/errors/hang";
import type { EnrichedEvent } from "@groundcover/rum-core/events/types";
import type { SDKOptions } from "../../config/types";
import { resolveHangThresholdMs } from "../hangs/hang-threshold";
import {
  busyMs,
  heaviestScript,
  observeLongAnimationFrames,
  pausedMs,
  renderMs,
  type LoafEntry,
} from "../hangs/long-animation-frames";
import { POSITION_WAIT_MS, positionFromEntry, ScriptPositions, type ScriptPosition } from "../hangs/script-positions";
import {
  creditedScript,
  hangAttributes,
  hangFingerprint,
  messageOf,
  routeOf,
  type HangReport,
} from "../hangs/hang-event";
import { HangLimiter } from "../hangs/hang-limiter";
import { epochMs } from "@/common/clock";
import { DialogPauses } from "../hangs/dialog-pauses";
import { PROBE_PRECISION_MS, TimerGapProbe, type TimerGap } from "../hangs/timer-gap-probe";

/**
 * Longer than this isn't a hang anyone waited out: the browser offers to close
 * a page frozen that long, and a gap that long is far more often a machine
 * that slept with both clocks running (Windows), which the probe can't tell.
 */
export const MAX_HANG_MS = 120_000;

// Main-thread hangs, sent as `AppHang` exceptions. Where the browser has Long
// Animation Frames (Chrome, Edge), each frame that lasted at least
// `options.hangThresholdMs` is one hang: `blocked` when the thread was busy
// that long, credited to the script that ran longest when that script ran for
// most of it, and `slow-frame` when the frame was only that late to be drawn.
// Elsewhere (Safari, Firefox) a 1-second timer
// probe measures how late it runs instead: the same event, with no script.
//
// The probe rests while nobody is there (`rest()`, after the session's idle
// timeout), and starts again on `wake()`: the user is back.
export class HangsListener extends BaseListener {
  private readonly positions = new ScriptPositions();
  private readonly dialogs = new DialogPauses();
  private readonly limiter = new HangLimiter();
  private threshold = 0;
  private stopObserving: (() => void) | null = null;
  private probe: TimerGapProbe | null = null;
  private active = false;
  // Hangs whose script position is still being read.
  private readonly pending = new Set<EnrichedEvent>();

  initialize(): void {
    this.active = true;
    const options = this.config.getConfig()?.options as Partial<SDKOptions> | undefined;
    this.threshold = resolveHangThresholdMs(options?.hangThresholdMs);
    this.dialogs.start();
    // Capture, so this runs before the SDK's own pagehide send.
    globalThis.addEventListener?.("pagehide", this.sendPending, true);
    this.stopObserving = observeLongAnimationFrames((entries) => {
      for (const entry of entries) this.handleEvent(entry);
    });
    if (!this.stopObserving && TimerGapProbe.canRun()) {
      this.probe = new TimerGapProbe({ onGap: this.handleTimerGap });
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
    globalThis.removeEventListener?.("pagehide", this.sendPending, true);
    this.pending.clear();
    this.limiter.clear();
  }

  /** Nobody has been here for the session's idle timeout: the probe stops. */
  rest(): void {
    this.probe?.stop();
  }

  /** The user is here: the probe starts again. */
  wake(): void {
    if (!this.active) return;
    try {
      this.probe?.start();
    } catch (error) {
      handleError(error);
    }
  }

  /** A long animation frame. */
  handleEvent(entry: LoafEntry): void {
    if (!this.active) return;
    try {
      // Most frames are far under the threshold: nothing else to work out.
      if (!(entry.duration >= this.threshold)) return;
      // Time in alert() and the like isn't the app hanging. The frame should
      // count it, but not every Chrome build does, so the SDK's own record of
      // open dialogs counts too.
      const paused = Math.max(pausedMs(entry), this.dialogs.overlapMs(entry.startTime, entry.startTime + entry.duration));
      const frame = entry.duration - paused;
      if (!isHang(frame, this.threshold)) return;
      // The frame was that long: was the thread busy for it, or only late to
      // draw? Both froze the page for the user, and they're told apart.
      const busy = busyMs(entry) - paused;
      const blocked = busy >= this.threshold;
      this.report({
        detector: "long-animation-frame",
        kind: blocked ? "blocked" : "slow-frame",
        startedAtMs: epochMs(entry.startTime),
        blockedMs: blocked ? busy : frame,
        frameDurationMs: entry.duration,
        pausedMs: paused,
        blockingDurationMs: entry.blockingDuration,
        renderMs: renderMs(entry),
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
      // The probe can't measure under its interval, so a lower threshold acts as that.
      if (!isHang(blocked, Math.max(this.threshold, PROBE_PRECISION_MS))) return;
      this.report({
        detector: "timer-gap",
        // A late timer is a busy thread: the probe sees no frames.
        kind: "blocked",
        startedAtMs: epochMs(gap.dueAtMs),
        blockedMs: blocked,
        precisionMs: PROBE_PRECISION_MS,
      });
    } catch (error) {
      handleError(error);
    }
  };

  private report(report: HangReport): void {
    const message = messageOf(report.kind, report.blockedMs);
    if (isIgnoredError({ type: APP_HANG, message }, this.config.getConfig()?.options?.errors?.ignore)) {
      this.logger.log("[hangs-listener] left out by options.errors.ignore");
      return;
    }
    // Built now, so it carries the page the hang happened on, not the one the
    // app moves to while the script's position is read.
    const route = routeOf(globalThis.location);
    const { send, skipped } = this.limiter.admit(
      hangFingerprint(report, { route, privacy: this.config.getPrivacy() }),
      report.startedAtMs
    );
    if (!send) {
      this.logger.log("[hangs-listener] not sent: its group was sent in the last minute");
      return;
    }
    const script = creditedScript(report);
    const immediate = script ? positionFromEntry(script) : null;
    const seen = this.buildEvent(report, route, immediate, skipped);
    if (!script || immediate || !this.positions.canRead(script)) {
      this.queueEvent(seen);
      return;
    }

    this.pending.add(seen);
    void Promise.race([
      this.positions.lookup(script),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), POSITION_WAIT_MS)),
    ]).then((position) => {
      if (!this.active || !this.pending.delete(seen)) return;
      try {
        if (!position) return this.queueEvent(seen);
        const event = this.buildEvent(report, route, position, skipped);
        // The page the platform stamped when the hang was seen.
        for (const key of this.enricher.reservedAttributeKeys) event.attributes![key] = seen.attributes?.[key];
        this.queueEvent(event);
      } catch (error) {
        handleError(error);
      }
    });
  }

  // The page is being left: hangs still waiting for their position go without it.
  private sendPending = (): void => {
    for (const event of this.pending) this.queueEvent(event);
    this.pending.clear();
  };

  buildEvent(report: HangReport, route: string, position: ScriptPosition | null, skipped = 0): EnrichedEvent {
    return this.enricher.enrich({
      type: "exception",
      // When the thread stopped, not when it was seen: a hang is known only
      // after it ends, after the input it held up.
      timestamp: msToNs(report.startedAtMs),
      attributes: hangAttributes(report, { route, privacy: this.config.getPrivacy(), position, skipped }),
      // No `dedup`: each hang sent is its own occurrence, with its own duration.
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

// The one rule for both detectors.
function isHang(blocked: number, threshold: number): boolean {
  return blocked >= threshold && blocked <= MAX_HANG_MS;
}
