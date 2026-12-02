import { sdkRequestInit } from "../../common/sdk-request";
import type { LoafScript } from "./long-animation-frames";

/**
 * Where in its script a Long Animation Frames entry's function starts, as the
 * 1-based line and column a stack frame carries, so the backend's source maps
 * resolve it as they resolve any other frame.
 *
 * Newer Chrome versions give the line and column. Others give only an offset
 * into the script's text, so the SDK reads the text (from the HTTP cache,
 * usually) up to that offset and counts lines itself. It reads only what the
 * page loaded as a script from its own origin: never the page (an inline
 * script's offset counts from its element, not the page), nor a URL the app
 * fetched. A Content-Security-Policy whose `connect-src` leaves out the page's
 * origin blocks the read, and reports it if it reports violations; after the
 * first read that fails that way, the SDK reads no more on this page.
 */
export type ScriptPosition = {
  lineno: number;
  colno: number;
  /** Where it came from: the browser, or the SDK's own read of the text. */
  source: "source-line" | "script-text";
};

const READ_TIMEOUT_MS = 10_000;
// Resource Timing's kinds for requests the app made itself.
const APP_REQUESTS = new Set(["fetch", "xmlhttprequest", "beacon", "iframe", "frame"]);

type Position = { lineno: number; colno: number };

/** The position the browser gave, if it gave one. */
export function positionFromEntry(script: LoafScript): ScriptPosition | null {
  const { sourceLine, sourceColumn } = script;
  if (typeof sourceLine === "number" && sourceLine > 0 && Number.isFinite(sourceLine)) {
    const colno = typeof sourceColumn === "number" && sourceColumn > 0 && Number.isFinite(sourceColumn) ? sourceColumn : 1;
    return { lineno: sourceLine, colno, source: "source-line" };
  }
  return null;
}

/**
 * Counts lines through a text, a chunk at a time, up to `offset`. A `\r`
 * before a `\n` belongs to the line it ends, so CRLF text counts the same.
 */
class LineCounter {
  private lineno = 1;
  private lineStart = 0;
  private read = 0;

  constructor(private readonly offset: number) {}

  /** The next chunk; the 1-based line and column, as V8 counts them, once the offset is in. */
  feed(chunk: string): Position | null {
    const base = this.read;
    for (let index = chunk.indexOf("\n"); index !== -1 && base + index < this.offset; index = chunk.indexOf("\n", index + 1)) {
      this.lineno += 1;
      this.lineStart = base + index + 1;
    }
    this.read += chunk.length;
    return this.offset < this.read ? { lineno: this.lineno, colno: this.offset - this.lineStart + 1 } : null;
  }
}

const isOffset = (offset: unknown): offset is number => typeof offset === "number" && Number.isInteger(offset) && offset >= 0;

/** The 1-based line and column of `offset` in `text`; null past the end. */
export function positionAt(text: string, offset: number): Position | null {
  return isOffset(offset) ? new LineCounter(offset).feed(text) : null;
}

export class ScriptPositions {
  // Each script position at most once per page.
  private readonly positions = new Map<string, Promise<Position | null>>();
  // The page's fetch when the SDK started: a wrapper the app adds later, which
  // could drop the SDK's mark on the request, never sees the read.
  private readonly fetch: typeof fetch | null =
    typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null;
  // A read failed on the network or the page's CSP: no more on this page.
  private blocked = false;

  /** Whether `lookup` can find this script's position: an offset, and a script the SDK may read. */
  canRead(script: LoafScript): boolean {
    return !this.blocked && this.fetch !== null && isOffset(script.sourceCharPosition) && readableUrl(script) !== null;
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
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = setTimeout(() => controller?.abort(), READ_TIMEOUT_MS);
    let response: Response;
    try {
      response = await this.fetch!(
        url,
        sdkRequestInit({ cache: "force-cache", credentials: "same-origin", signal: controller?.signal })
      );
    } catch {
      this.blocked = true;
      clearTimeout(timer);
      return null;
    }
    try {
      if (!response.ok) return null;
      // An app server answering an unknown path with its HTML page.
      if (/html/i.test(response.headers.get("content-type") ?? "")) return null;
      const counter = new LineCounter(offset);
      if (!response.body || typeof TextDecoderStream !== "function") return counter.feed(await response.text());
      // Only as far as the offset: no more of the script is decoded or kept.
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return null;
          const position = counter.feed(value);
          if (position) return position;
        }
      } finally {
        reader.cancel().catch(() => {});
      }
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}

// The script's URL, if the page loaded it as a script from its own origin: a
// <script src>, or a request the browser made for one (a module import, a
// preload). Null for the page itself, for a URL only the app fetched, and for
// any other origin.
function readableUrl(script: LoafScript): string | null {
  try {
    const location = globalThis.location;
    if (!script.sourceURL || !location) return null;
    const url = new URL(script.sourceURL, location.href);
    if (url.origin !== location.origin || !/^https?:$/.test(url.protocol)) return null;
    url.hash = "";
    const href = url.href;
    const withoutHash = (src: string) => src.split("#")[0];
    if (Array.from(globalThis.document?.scripts ?? []).some((element) => withoutHash(element.src) === href)) return href;
    const entries = (globalThis.performance?.getEntriesByName?.(href, "resource") ?? []) as PerformanceResourceTiming[];
    return entries.some((entry) => !APP_REQUESTS.has(entry.initiatorType)) ? href : null;
  } catch {
    return null;
  }
}
