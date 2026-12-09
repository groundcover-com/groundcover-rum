import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, type Page } from "@playwright/test";
import type { EventType } from "./utils";

/**
 * A collector stub for specs that need to know what ARRIVED, not just what the
 * page sent: sends made while a page is torn down, and sends made on the next
 * page load for a page that crashed.
 *
 * It listens on 127.0.0.1 while the playground is served from localhost, so
 * it's another origin, and the SDK's `apikey` header makes the browser send a
 * CORS preflight first, as it does against a real collector. Point the
 * playground at it with `?gcdsn=<origin>` (see `playgroundUrl`).
 */
export type ReceivedEvent = {
  type: string;
  timestamp?: number;
  attributes?: Record<string, any>;
};

export type ReceivedBatch = {
  sessionAttributes?: { session_id?: string; [key: string]: unknown };
  events?: ReceivedEvent[];
};

export type Collector = {
  origin: string;
  /** Every request, in arrival order (`OPTIONS /`, `POST /`, `GET /widget.js`). */
  requests: string[];
  /**
   * Serve `source` as JavaScript at `path`: without CORS headers, as a
   * third-party widget is, or with them (`cors`), as a CDN serves an app's own
   * scripts.
   */
  serveScript: (path: string, source: string, options?: { cors?: boolean }) => void;
  /** Every batch answered 2xx, in arrival order. */
  batches: ReceivedBatch[];
  /** Every batch answered 5xx by `failNext`, in arrival order. */
  rejected: ReceivedBatch[];
  /** Answer the next `count` batches with a 500, as a collector outage does. */
  failNext: (count?: number) => void;
  close: () => Promise<void>;
};

export async function startCollector(): Promise<Collector> {
  const batches: ReceivedBatch[] = [];
  const rejected: ReceivedBatch[] = [];
  const requests: string[] = [];
  const scripts = new Map<string, { source: string; cors: boolean }>();
  let failures = 0;
  const server: Server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    const script = request.method === "GET" ? scripts.get(request.url ?? "") : undefined;
    if (script !== undefined) {
      response
        .writeHead(200, { "content-type": "text/javascript", ...(script.cors ? { "access-control-allow-origin": "*" } : {}) })
        .end(script.source);
      return;
    }
    response.setHeader("Access-Control-Allow-Origin", "*");
    response.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    response.setHeader("Access-Control-Allow-Headers", "content-type, content-encoding, apikey");
    if (request.method === "OPTIONS") {
      response.writeHead(204).end();
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      // The playground turns compression off, so a batch is plain JSON.
      let batch: ReceivedBatch | undefined;
      try {
        batch = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        /* not a batch */
      }
      if (failures > 0) {
        failures -= 1;
        if (batch) rejected.push(batch);
        response.writeHead(500).end();
        return;
      }
      if (batch) batches.push(batch);
      response.writeHead(200).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    serveScript: (path, source, options = {}) => {
      scripts.set(path, { source, cors: options.cors === true });
    },
    batches,
    rejected,
    failNext: (count = 1) => {
      failures += count;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export function eventsOf(batches: ReceivedBatch[], type?: EventType | string): ReceivedEvent[] {
  const events = batches.flatMap((batch) => batch.events ?? []);
  return type ? events.filter((event) => event.type === type) : events;
}

/** Exceptions of one `error_type` (`AppHang`, `PageCrash`), with the batch each came in. */
export function exceptionsOfType(
  batches: ReceivedBatch[],
  errorType: string
): Array<{ event: ReceivedEvent; batch: ReceivedBatch }> {
  return batches.flatMap((batch) =>
    (batch.events ?? [])
      .filter((event) => event.type === "exception" && event.attributes?.error_type === errorType)
      .map((event) => ({ event, batch }))
  );
}

const BASE = process.env.PLAYGROUND_URL || "http://localhost:4173";

/**
 * The playground URL that sends to `collector`, with `options` merged over the
 * playground's defaults (the `?gcp=` hook) and any extra query parameters
 * (`gcblock`, ...).
 */
export function playgroundUrl(
  collector: Pick<Collector, "origin">,
  options?: Record<string, unknown>,
  extra: Record<string, string> = {},
  path = "/"
): string {
  const params = new URLSearchParams({ gcdsn: collector.origin, ...extra });
  if (options) params.set("gcp", Buffer.from(JSON.stringify(options)).toString("base64"));
  return `${BASE}${path}?${params}`;
}

/** Playground options that send each event as it's added, without waiting for the batch timer. */
export const FLUSH_EACH = { transport: { batchSize: 1 } };

/** Opens the playground, sending to `collector`, and waits for it to render. */
export async function openPlayground(
  page: Page,
  collector: Pick<Collector, "origin">,
  options?: Record<string, unknown>,
  extra: Record<string, string> = {}
): Promise<void> {
  await page.goto(playgroundUrl(collector, options, extra));
  await expect(page.getByText("groundcover SDK Playground")).toBeVisible();
}

/** Whether the browser has Long Animation Frames (Chromium). */
export const hasLongAnimationFrames = (page: Page): Promise<boolean> =>
  page.evaluate(() => PerformanceObserver.supportedEntryTypes?.includes("long-animation-frame") ?? false);

/**
 * Sends a custom event and waits for it to arrive: whatever the page sent
 * before it has arrived too. How a spec shows that nothing was sent.
 */
export async function sendSentinel(page: Page, collector: Pick<Collector, "batches">, name: string): Promise<void> {
  await page.evaluate((event) => window.groundcover?.sendCustomEvent({ event, attributes: {} }), name);
  await expect
    .poll(() => eventsOf(collector.batches, "custom").some((event) => event.attributes?.custom_event_name === name), {
      message: "the sentinel should arrive",
      timeout: 10_000,
    })
    .toBe(true);
}
