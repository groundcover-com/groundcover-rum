import { sdkRequestInit } from "../../common/sdk-request";
import type { LoafScript } from "./long-animation-frames";

/**
 * Where in its script a Long Animation Frames entry's function starts, as the
 * 1-based line and column a stack frame carries, so the backend's source maps
 * resolve it as they resolve any other frame.
 *
 * Newer Chrome versions give the line and column. Others give only an offset
 * into the script's text, so the SDK reads the text (from the HTTP cache,
 * usually) and counts lines itself. It reads only scripts from the page's own
 * origin: no cross-origin downloads, and no reads a Content-Security-Policy
 * would report. Each script is read at most once per page.
 */
export type ScriptPosition = {
  lineno: number;
  colno: number;
  /** Where it came from: the browser, or the SDK's own read of the text. */
  source: "source-line" | "script-text";
};

// A script larger than this isn't read: holding its text costs more than one
// frame's position is worth.
const MAX_SCRIPT_CHARS = 16 * 1024 * 1024;
const READ_TIMEOUT_MS = 10_000;

type ScriptText = { length: number; lineStarts: number[] };

/** The position the browser gave, if it gave one. */
export function positionFromEntry(script: LoafScript): ScriptPosition | null {
  const { sourceLine, sourceColumn } = script;
  if (typeof sourceLine === "number" && sourceLine > 0 && Number.isFinite(sourceLine)) {
    const colno = typeof sourceColumn === "number" && sourceColumn > 0 && Number.isFinite(sourceColumn) ? sourceColumn : 1;
    return { lineno: sourceLine, colno, source: "source-line" };
  }
  return null;
}

/** Offsets where each line starts. */
export function lineStartsOf(text: string): number[] {
  const starts = [0];
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    starts.push(index + 1);
  }
  return starts;
}

/**
 * The 1-based line and column of `offset` in a text with these line starts and
 * this length, as V8 counts them; null past the end. A `\r` before a `\n`
 * belongs to the line it ends, so CRLF text counts the same.
 */
export function positionAt(text: ScriptText, offset: number): { lineno: number; colno: number } | null {
  if (!Number.isInteger(offset) || offset < 0 || offset >= text.length) return null;
  const { lineStarts } = text;
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (lineStarts[middle]! <= offset) low = middle;
    else high = middle - 1;
  }
  return { lineno: low + 1, colno: offset - lineStarts[low]! + 1 };
}

export class ScriptPositions {
  private readonly texts = new Map<string, Promise<ScriptText | null>>();

  /**
   * Whether `lookup` can find this script's position: it has an offset and a
   * same-origin URL that isn't the page itself (an inline script's offset
   * counts from the script element, not the page).
   */
  canRead(script: LoafScript): boolean {
    return this.readableUrl(script) !== null;
  }

  /** The position, from the script's text; null when it can't be read. Never rejects. */
  async lookup(script: LoafScript): Promise<ScriptPosition | null> {
    const url = this.readableUrl(script);
    if (!url) return null;
    try {
      let text = this.texts.get(url);
      if (!text) {
        text = readScript(url);
        this.texts.set(url, text);
      }
      const read = await text;
      const position = read ? positionAt(read, script.sourceCharPosition as number) : null;
      return position ? { ...position, source: "script-text" } : null;
    } catch {
      return null;
    }
  }

  private readableUrl(script: LoafScript): string | null {
    try {
      const offset = script.sourceCharPosition;
      if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) return null;
      if (!script.sourceURL) return null;
      const location = globalThis.location;
      if (!location) return null;
      const url = new URL(script.sourceURL, location.href);
      if (url.origin !== location.origin) return null;
      if (!/^https?:$/.test(url.protocol)) return null;
      url.hash = "";
      const page = new URL(location.href);
      page.hash = "";
      if (url.href === page.href) return null;
      return url.href;
    } catch {
      return null;
    }
  }
}

async function readScript(url: string): Promise<ScriptText | null> {
  const fetchFn = globalThis.fetch;
  if (typeof fetchFn !== "function") return null;
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = setTimeout(() => controller?.abort(), READ_TIMEOUT_MS);
  try {
    const response = await fetchFn(
      url,
      sdkRequestInit({ cache: "force-cache", credentials: "same-origin", signal: controller?.signal })
    );
    if (!response.ok) return null;
    // An app server answering an unknown path with its HTML page.
    if (/html/i.test(response.headers.get("content-type") ?? "")) return null;
    const length = Number(response.headers.get("content-length"));
    if (Number.isFinite(length) && length > MAX_SCRIPT_CHARS * 4) return null;
    const text = await response.text();
    if (text.length > MAX_SCRIPT_CHARS) return null;
    return { length: text.length, lineStarts: lineStartsOf(text) };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
