import { BaseListener } from "@groundcover/rum-core/events/listeners/base-listener";
import { handleError } from "@groundcover/rum-core/common/error-handler";
import { msToNs } from "@groundcover/rum-core/common/global";
import { isIgnoredError } from "@groundcover/rum-core/events/errors/ignore-errors";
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
import { APP_HANG, hangAttributes, hangMessage, routeOf, type HangReport } from "../hangs/hang-event";
import { HiddenIntervals } from "../hangs/hidden-intervals";
import { DialogPauses } from "../hangs/dialog-pauses";
import { PROBE_PRECISION_MS, TimerGapProbe, type TimerGap } from "../hangs/timer-gap-probe";

/** No more than this many hangs per session: a page that hangs on every click says so in ten. */
export const MAX_HANGS_PER_SESSION = 10;
/** How long a hang waits for its position before it's sent without one. */
export const POSITION_WAIT_MS = 3_000;
// sessionStorage, so the count holds across the page loads of one session in
// this tab: a multi-page app can't send ten per page view.
const HANG_COUNT_KEY = "gc_rum_hang_count";

export interface HangsListenerOptions {
  /** The current session's id, for the per-session cap. */
  sessionId: () => string;
}

type PendingHang = { report: HangReport; timer: ReturnType<typeof setTimeout>; settle: (position: ScriptPosition | null) => void };

// Main-thread hangs, sent as `AppHang` exceptions. Where the browser has Long
// Animation Frames (Chrome, Edge), each frame whose code kept the thread
// busy for at least `options.hangThresholdMs` is one hang, credited to the
// script that ran longest in it. Elsewhere (Safari, Firefox) a 1-second timer
// probe measures how late it runs instead: the same event, with no script.
export class HangsListener extends BaseListener {
  private readonly sessionId: () => string;
  private readonly positions = new ScriptPositions();
  private readonly pending = new Set<PendingHang>();
  private readonly hidden = new HiddenIntervals();
  private readonly dialogs = new DialogPauses();
  private stopObserving: (() => void) | null = null;
  private probe: TimerGapProbe | null = null;
  private active = false;
  // Used when sessionStorage can't be: the count then holds for this page only.
  private memoryCount: { sessionId: string; count: number } | null = null;

  constructor(deps: ListenerDeps, options: HangsListenerOptions) {
    super(deps);
    this.sessionId = options.sessionId;
  }

  initialize(): void {
    this.active = true;
    this.hidden.start();
    this.dialogs.start();
    this.stopObserving = observeLongAnimationFrames((entries) => {
      for (const entry of entries) this.handleEvent(entry);
    });
    if (!this.stopObserving && TimerGapProbe.canRun()) {
      this.probe = new TimerGapProbe({
        onGap: this.handleTimerGap,
        dialogMs: (start, end) => this.dialogs.overlapMs(start, end),
        wasHidden: (start, end) => this.hidden.overlaps(start, end),
      });
      this.probe.start();
    }
  }

  destroy(): void {
    this.active = false;
    this.stopObserving?.();
    this.stopObserving = null;
    this.probe?.stop();
    this.probe = null;
    this.hidden.stop();
    this.dialogs.stop();
    for (const hang of this.pending) clearTimeout(hang.timer);
    this.pending.clear();
  }

  /** A long animation frame. */
  handleEvent(entry: LoafEntry): void {
    if (!this.active) return;
    try {
      const end = entry.startTime + entry.duration;
      // Time in alert() and the like isn't the app hanging. The frame should
      // count it, but not every Chrome build does, so the SDK's own record of
      // open dialogs counts too.
      const dialogMs = this.dialogs.overlapMs(entry.startTime, end);
      const blocked = blockedMs(entry, dialogMs);
      if (blocked < this.thresholdMs()) return;
      // Work a background tab did isn't a hang anyone saw.
      if (this.hidden.overlaps(entry.startTime, end)) return;
      const heaviest = heaviestScript(entry);
      this.report({
        detector: "long-animation-frame",
        startedAtMs: timeOrigin() + entry.startTime,
        blockedMs: blocked,
        frameDurationMs: entry.duration,
        pausedMs: Math.max(pausedMs(entry), dialogMs),
        blockingDurationMs: entry.blockingDuration,
        scripts: entry.scripts,
        heaviest,
      });
    } catch (error) {
      handleError(error);
    }
  }

  /** A tick of the timer probe that ran late. */
  handleTimerGap = (gap: TimerGap): void => {
    if (!this.active) return;
    try {
      // The probe can't measure under its interval, so a lower threshold acts as that.
      const threshold = Math.max(this.thresholdMs(), PROBE_PRECISION_MS);
      if (gap.lateMs < threshold) return;
      this.report({
        detector: "timer-gap",
        startedAtMs: timeOrigin() + gap.dueAtMs,
        blockedMs: gap.lateMs,
        precisionMs: PROBE_PRECISION_MS,
      });
    } catch (error) {
      handleError(error);
    }
  };

  /**
   * Sends the hangs still waiting for their position, without one. Called as
   * the page is hidden or left, before the SDK's last send.
   */
  flushPending(): void {
    for (const hang of [...this.pending]) hang.settle(null);
  }

  private thresholdMs(): number {
    const options = this.config.getConfig()?.options as Partial<SDKOptions> | undefined;
    return resolveHangThresholdMs(options?.hangThresholdMs);
  }

  private report(report: HangReport): void {
    const message = hangMessage(report.blockedMs);
    if (isIgnoredError({ type: APP_HANG, message }, this.config.getConfig()?.options?.errors?.ignore)) {
      this.logger.log("[hangs-listener] left out by options.errors.ignore");
      return;
    }
    if (!this.takeSessionSlot()) {
      this.logger.log("[hangs-listener] session cap reached");
      return;
    }
    // The page's route now, not when the position arrives: the hang happened here.
    const route = routeOf(globalThis.location);
    const script = report.heaviest;
    const immediate = script ? positionFromEntry(script) : null;
    if (!script || immediate || !this.positions.canRead(script)) {
      this.queueEvent(this.buildEvent(report, route, immediate));
      return;
    }

    let settled = false;
    const hang: PendingHang = {
      report,
      timer: setTimeout(() => hang.settle(null), POSITION_WAIT_MS),
      settle: (position) => {
        if (settled) return;
        settled = true;
        clearTimeout(hang.timer);
        this.pending.delete(hang);
        if (!this.active) return;
        try {
          this.queueEvent(this.buildEvent(report, route, position));
        } catch (error) {
          handleError(error);
        }
      },
    };
    this.pending.add(hang);
    void this.positions.lookup(script).then(hang.settle, () => hang.settle(null));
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

  // Counts this hang against the session's cap; false when the cap is reached.
  private takeSessionSlot(): boolean {
    const sessionId = this.sessionId();
    const stored = readCount();
    const current = stored !== undefined ? stored : this.memoryCount;
    const count = current && current.sessionId === sessionId ? current.count : 0;
    if (count >= MAX_HANGS_PER_SESSION) return false;
    const next = { sessionId, count: count + 1 };
    this.memoryCount = next;
    writeCount(next);
    return true;
  }
}

function timeOrigin(): number {
  const origin = globalThis.performance?.timeOrigin;
  return typeof origin === "number" && Number.isFinite(origin) ? origin : Date.now() - (globalThis.performance?.now() ?? 0);
}

// undefined: sessionStorage can't be read; null: nothing stored yet.
function readCount(): { sessionId: string; count: number } | null | undefined {
  try {
    const raw = globalThis.sessionStorage?.getItem(HANG_COUNT_KEY);
    if (raw == null) return globalThis.sessionStorage ? null : undefined;
    const parsed = JSON.parse(raw) as { sessionId?: unknown; count?: unknown };
    return typeof parsed.sessionId === "string" && typeof parsed.count === "number"
      ? { sessionId: parsed.sessionId, count: parsed.count }
      : null;
  } catch {
    return undefined;
  }
}

function writeCount(value: { sessionId: string; count: number }): void {
  try {
    globalThis.sessionStorage?.setItem(HANG_COUNT_KEY, JSON.stringify(value));
  } catch {
    // Storage full or blocked: the in-memory count still holds for this page.
  }
}
