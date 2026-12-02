import type { LoafScript } from "./long-animation-frames";

/**
 * Where in its script a Long Animation Frames entry's function starts, as the
 * 1-based line and column a stack frame carries, so the backend's source maps
 * resolve it as they resolve any other frame.
 *
 * Newer Chrome versions give the line and column. Others give only an offset
 * into the script's text, so the SDK reads the text (from the HTTP cache,
 * usually) and counts lines itself. It reads only scripts from the page's own
 * origin, and never the page itself, at the URL it loaded at or its current
 * one (an inline script's offset counts from its element, not the page). An
 * HTML answer is never read. A Content-Security-Policy whose `connect-src`
 * leaves out the page's origin blocks the read, and reports it if it reports
 * violations; after a read the browser refuses, or one that takes longer than
 * a hang waits for it, the SDK reads no more on this page.
 */
export type ScriptPosition = {
  lineno: number;
  colno: number;
  /** Where it came from: the browser, or the SDK's own read of the text. */
  source: "source-line" | "script-text";
};

type Position = { lineno: number; colno: number };

/** How long a hang waits for its position before it's sent without one; a read is given up then too. */
export const POSITION_WAIT_MS = 3_000;

// The page's fetch, taken when the SDK loads, before its network listener wraps
// it, so a read is neither reported nor traced.
const pageFetch: typeof fetch | null = typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null;

/** The position the browser gave, if it gave one. */
export function positionFromEntry(script: LoafScript): ScriptPosition | null {
  const { sourceLine, sourceColumn } = script;
  if (typeof sourceLine === "number" && sourceLine > 0 && Number.isFinite(sourceLine)) {
    const colno = typeof sourceColumn === "number" && sourceColumn > 0 && Number.isFinite(sourceColumn) ? sourceColumn : 1;
    return { lineno: sourceLine, colno, source: "source-line" };
  }
  return null;
}

const isOffset = (offset: unknown): offset is number => typeof offset === "number" && Number.isInteger(offset) && offset >= 0;

/**
 * The 1-based line and column of `offset` in `text`, counting lines at `\n`
 * only, as source maps do; null past the end. A `\r` before a `\n` belongs to
 * the line it ends.
 */
export function positionAt(text: string, offset: number): Position | null {
  if (!isOffset(offset) || offset >= text.length) return null;
  const lines = text.slice(0, offset).split("\n");
  return { lineno: lines.length, colno: lines[lines.length - 1]!.length + 1 };
}

export class ScriptPositions {
  // Each script position at most once per page.
  private readonly positions = new Map<string, Promise<Position | null>>();
  // A read was refused (the network, the page's CSP) or stalled: no more on this page.
  private blocked = false;

  constructor(private readonly fetch: typeof globalThis.fetch | null = pageFetch) {}

  /**
   * Whether `lookup` can find this script's position: an offset past the start
   * (at 0 the text can only say 1:1), and a script the SDK may read.
   */
  canRead(script: LoafScript): boolean {
    return (
      !this.blocked &&
      this.fetch !== null &&
      isOffset(script.sourceCharPosition) &&
      script.sourceCharPosition > 0 &&
      readableUrl(script) !== null
    );
  }

  /** The position, from the script's text; null when it can't be read. Never rejects. */
  async lookup(script: LoafScript): Promise<ScriptPosition | null> {
    try {
      if (!this.canRead(script)) return null;
      const url = readableUrl(script)!;
      const offset = script.sourceCharPosition as number;
      const key = `${url}#${offset}`;
      let position = this.positions.get(key);
      if (!position) {
        position = this.read(url, offset);
        this.positions.set(key, position);
      }
      const found = await position;
      return found ? { ...found, source: "script-text" } : null;
    } catch {
      return null;
    }
  }

  private async read(url: string, offset: number): Promise<Position | null> {
    let response: Response;
    try {
      response = await this.fetch!(url, {
        cache: "force-cache",
        credentials: "same-origin",
        signal: globalThis.AbortSignal?.timeout?.(POSITION_WAIT_MS),
      });
    } catch {
      this.blocked = true;
      return null;
    }
    try {
      if (!response.ok) return null;
      // An app server answering an unknown path with its HTML page.
      if (/html/i.test(response.headers.get("content-type") ?? "")) return null;
      return positionAt(await response.text(), offset);
    } catch {
      return null;
    }
  }
}

// The script's URL, if it's from the page's own origin and isn't the page
// itself, whose inline scripts count offsets from their own start: at the URL
// it loaded at, or at its current one after a pushState.
function readableUrl(script: LoafScript): string | null {
  try {
    const location = globalThis.location;
    if (!script.sourceURL || !location) return null;
    const url = new URL(script.sourceURL, location.href);
    if (url.origin !== location.origin || !/^https?:$/.test(url.protocol)) return null;
    url.hash = "";
    const pages = [globalThis.performance?.getEntriesByType?.("navigation")[0]?.name, location.href];
    return pages.some((page) => page?.split("#")[0] === url.href) ? null : url.href;
  } catch {
    return null;
  }
}
