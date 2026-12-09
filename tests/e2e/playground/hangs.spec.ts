import { expect, test, type Page } from "@playwright/test";
import {
  exceptionsOfType,
  FLUSH_EACH,
  hasLongAnimationFrames,
  openPlayground,
  sendSentinel,
  startCollector,
  type Collector,
  type ReceivedEvent,
} from "./collector";

/**
 * Main-thread hangs, end to end: the SDK sends a hang as an `AppHang`
 * exception. Chromium detects it with Long Animation Frames and credits the
 * app's function, with a line and column the SDK finds by reading the script.
 * Firefox and WebKit have no Long Animation Frames, so a 1-second timer probe
 * measures how late it runs instead, with no frames.
 *
 * Harness notes:
 * - No page.clock here. It replaces `performance`, which both detectors read,
 *   and a frozen page stalls it.
 * - `transport.batchSize: 1`, so each event is sent as it's added and a hang
 *   arrives without waiting for the batch timer.
 * - A hang is a busy loop in a click handler (the playground's Hangs and
 *   Crashes buttons). A click is also the interaction the SDK waits for before
 *   it sends anything.
 * - To show that nothing was sent, a spec waits past a probe tick, sends a
 *   custom event and waits for it: whatever was sent before it has arrived.
 * - The timer probe's estimate is a lower bound, up to 1 s under the block,
 *   since a block can start just after a tick. So a 3 s block always clears
 *   the 2 s default, a 2 s block clears 1000 ms, and a 1 s block never clears
 *   2 s.
 */
// Past a probe tick, with time for a send to land.
const SETTLE_MS = 2_500;
const BUNDLE = /\/assets\/index-[^/]*\.js$/;
// Every listener but hangs.
const WITHOUT_HANGS = ["dom", "exceptions", "logs", "pageload", "navigation", "performance", "replay", "network", "crashes"];

const hangs = (collector: Collector): ReceivedEvent[] =>
  exceptionsOfType(collector.batches, "AppHang").map(({ event }) => event);

async function waitForHangs(collector: Collector, count = 1): Promise<ReceivedEvent[]> {
  await expect
    .poll(() => hangs(collector).length, { message: `${count} AppHang should arrive`, timeout: 15_000 })
    .toBeGreaterThanOrEqual(count);
  return hangs(collector);
}

async function expectNoHang(page: Page, collector: Collector): Promise<void> {
  await page.waitForTimeout(SETTLE_MS);
  await sendSentinel(page, collector, "after-the-block");
  expect(hangs(collector), "no AppHang should be sent").toHaveLength(0);
}

// The first stack frame as the wire carries it: the SDK flattens nested
// attributes, so the frame's keys carry its index.
function frameOf(event: ReceivedEvent) {
  const frame = (event.attributes?.error_stacktrace as Array<Record<string, unknown>> | undefined)?.[0];
  if (!frame) return undefined;
  return {
    filename: frame["error_stacktrace[0].filename"] as string,
    function: frame["error_stacktrace[0].function"] as string,
    lineno: frame["error_stacktrace[0].lineno"] as number,
    colno: frame["error_stacktrace[0].colno"] as number,
  };
}

// The script's text from the 1-based line and column on, as a source map
// would find it.
async function textAt(page: Page, url: string, lineno: number, colno: number, length = 300): Promise<string> {
  const text = await (await page.request.get(url)).text();
  const lines = text.split("\n");
  let offset = 0;
  for (let line = 0; line < lineno - 1; line++) offset += lines[line]!.length + 1;
  offset += colno - 1;
  return text.slice(offset, offset + length);
}

test.describe("RUM SDK | Main-thread hangs", () => {
  let collector: Collector;
  const open = (page: Page, options: Record<string, unknown> = {}, extra: Record<string, string> = {}): Promise<void> =>
    openPlayground(page, collector, { ...FLUSH_EACH, ...options }, extra);

  test.beforeEach(async () => {
    collector = await startCollector();
  });

  test.afterEach(async () => {
    await collector.close();
  });

  test("a 3 s block is sent as one AppHang", async ({ page }) => {
    await open(page);
    const frames = await hasLongAnimationFrames(page);

    await page.locator("#hang-3s").click();

    const [hang, ...rest] = await waitForHangs(collector);
    await page.waitForTimeout(SETTLE_MS);
    expect(rest).toHaveLength(0);
    expect(hangs(collector)).toHaveLength(1);
    expect(hang!.attributes).toMatchObject({
      error_type: "AppHang",
      error_handled: false,
      "error_metadata.detector": frames ? "long-animation-frame" : "timer-gap",
      "error_metadata.recovered": true,
    });
    const blocked = hang!.attributes!["error_metadata.hang_duration_ms"] as number;
    expect(hang!.attributes!.error_message).toBe("Page stopped responding");
    // Long Animation Frames gives the time the thread was busy, worked out
    // from the frame's blocking time, so it can land a little under the loop's
    // 3 s; the probe's 1 s tick can start up to a second into the block.
    expect(blocked).toBeGreaterThanOrEqual(frames ? 2_900 : 2_000);
    expect(blocked).toBeLessThan(5_000);
    if (frames) {
      expect(hang!.attributes).toMatchObject({ "error_metadata.kind": "blocked", "error_metadata.cause": "script" });
    } else {
      expect(hang!.attributes).toMatchObject({ "error_metadata.kind": "blocked", "error_metadata.cause": "timer" });
      expect(hang!.attributes).toMatchObject({ "error_metadata.precision_ms": 1_000 });
      expect(hang!.attributes!.error_fingerprint).toBe("AppHang");
    }
  });

  test("the frame points at a native listener's handler, at the line and column a source map needs", async ({ page }) => {
    await open(page);
    test.skip(!(await hasLongAnimationFrames(page)), "frames need Long Animation Frames (Chromium)");

    await page.locator("#hang-native-3s").click();

    const [hang] = await waitForHangs(collector);
    expect(hang!.attributes).toMatchObject({
      "error_metadata.detector": "long-animation-frame",
      error_fingerprint: "AppHang",
    });
    expect(["script-text", "source-line"]).toContain(hang!.attributes!["error_metadata.position"]);
    const frame = frameOf(hang!)!;
    expect(frame.filename).toMatch(BUNDLE);
    expect(frame.lineno).toBeGreaterThan(0);
    expect(frame.colno).toBeGreaterThan(0);
    // The playground's handler logs this marker first thing.
    expect(await textAt(page, frame.filename, frame.lineno, frame.colno)).toContain("gc-native-hang-handler");
  });

  test("a React onClick hang credits the app's code, not an SDK wrapper", async ({ page }) => {
    await open(page);
    test.skip(!(await hasLongAnimationFrames(page)), "frames need Long Animation Frames (Chromium)");

    // Two different listeners. Wrapped by the SDK, both would be credited to
    // the one wrapper function, at one position.
    await page.locator("#hang-native-3s").click();
    const [native] = await waitForHangs(collector, 1);
    await page.locator("#hang-3s").click();
    const [, react] = await waitForHangs(collector, 2);

    const nativeFrame = frameOf(native!)!;
    const reactFrame = frameOf(react!)!;
    expect(reactFrame.filename).toMatch(BUNDLE);
    expect(reactFrame.lineno).toBeGreaterThan(0);
    expect([reactFrame.lineno, reactFrame.colno]).not.toEqual([nativeFrame.lineno, nativeFrame.colno]);
    expect(await textAt(page, reactFrame.filename, reactFrame.lineno, reactFrame.colno)).not.toContain(
      "gc-native-hang-handler"
    );
  });

  test("a cross-origin script isn't read, and its hang is sent without a position", async ({ page }) => {
    collector.serveScript(
      "/widget.js",
      `(function () {
        var button = document.createElement("button");
        button.id = "widget-block";
        button.textContent = "Widget Block";
        button.addEventListener("click", function widgetBlock() {
          var end = performance.now() + 3000;
          while (performance.now() < end) {}
        });
        document.body.appendChild(button);
      })();`
    );
    await open(page);
    test.skip(!(await hasLongAnimationFrames(page)), "frames need Long Animation Frames (Chromium)");
    // Loaded without crossorigin, as most third-party widgets are.
    await page.evaluate((src) => {
      const script = document.createElement("script");
      script.src = src;
      document.head.appendChild(script);
    }, `${collector.origin}/widget.js`);

    await page.locator("#widget-block").click();

    const [hang] = await waitForHangs(collector);
    expect(hang!.attributes).toMatchObject({ "error_metadata.position": "none" });
    expect(frameOf(hang!)).toMatchObject({ filename: `${collector.origin}/widget.js`, lineno: 0, colno: 0 });
    expect(collector.requests.filter((request) => request === "GET /widget.js"), "only the page loaded it").toHaveLength(1);
  });

  test("a cross-origin script the page loads with CORS is read, but not a plain script beside it on that origin", async ({ page }) => {
    const widget = (name: string) => `// ${name}
      (function () {
        var button = document.createElement("button");
        button.id = "${name}";
        button.textContent = "${name}";
        button.addEventListener("click", function () {
          var marker = "${name}-handler";
          var end = performance.now() + 3000;
          while (performance.now() < end) {}
        });
        document.body.appendChild(button);
      })();`;
    collector.serveScript("/cdn-app.js", widget("cdn-block"), { cors: true });
    // The server would allow a read, but the page's tag doesn't say so.
    collector.serveScript("/cdn-plain.js", widget("plain-block"), { cors: true });
    await open(page);
    test.skip(!(await hasLongAnimationFrames(page)), "frames need Long Animation Frames (Chromium)");
    await page.evaluate((origin) => {
      const withCors = document.createElement("script");
      withCors.src = `${origin}/cdn-app.js`;
      withCors.crossOrigin = "anonymous";
      const plain = document.createElement("script");
      plain.src = `${origin}/cdn-plain.js`;
      document.head.append(withCors, plain);
    }, collector.origin);

    await page.locator("#cdn-block").click();
    const [read] = await waitForHangs(collector, 1);
    expect(["script-text", "source-line"]).toContain(read!.attributes!["error_metadata.position"]);
    const frame = frameOf(read!)!;
    expect(frame.filename).toBe(`${collector.origin}/cdn-app.js`);
    expect(await textAt(page, frame.filename, frame.lineno, frame.colno)).toContain("cdn-block-handler");

    await page.locator("#plain-block").click();
    const [, unread] = await waitForHangs(collector, 2);
    expect(unread!.attributes).toMatchObject({ "error_metadata.position": "none" });
    expect(frameOf(unread!)).toMatchObject({ filename: `${collector.origin}/cdn-plain.js`, lineno: 0, colno: 0 });
    expect(collector.requests.filter((request) => request === "GET /cdn-plain.js"), "only the page loaded it").toHaveLength(1);
  });

  test("leaving while the position is read still sends the hang", async ({ page }) => {
    // The SDK's read of its script is held for good by a fetch wrapper set up
    // before the SDK starts (the SDK reads with the fetch it found then). Not
    // with page.route: a routed page can lose its last send, as it's left,
    // when that send needs a new CORS preflight.
    await page.addInitScript((bundle) => {
      const pageFetch = window.fetch.bind(window);
      window.fetch = (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (new RegExp(bundle).test(url)) {
          (window as unknown as { __gcReadStarted?: boolean }).__gcReadStarted = true;
          return new Promise<Response>(() => {});
        }
        return pageFetch(input, init);
      };
    }, BUNDLE.source);
    // A batch the leave can't fill: the hang sent as the page goes must ride
    // the leave's own send.
    await open(page, { transport: { batchSize: 1_000 } });
    test.skip(!(await hasLongAnimationFrames(page)), "the position read needs Long Animation Frames (Chromium)");

    await page.locator("#hang-3s").click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __gcReadStarted?: boolean }).__gcReadStarted === true), {
        message: "the SDK should start reading the script",
      })
      .toBe(true);
    expect(hangs(collector), "the hang waits for its position").toHaveLength(0);

    await page.goto("about:blank");

    const [hang] = await waitForHangs(collector);
    expect(hang!.attributes).toMatchObject({ "error_metadata.position": "none" });
  });

  test("an alert() held open for 3 s isn't a hang", async ({ page }) => {
    await open(page);
    page.once("dialog", async (dialog) => {
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      await dialog.dismiss();
    });

    await page.locator("#hold-alert").click();

    await expectNoHang(page, collector);
  });

  test("a block under the 2 s default isn't sent", async ({ page }) => {
    await open(page);

    await page.locator("#hang-1s").click();

    await expectNoHang(page, collector);
  });

  test("options.hangThresholdMs lowers the bar", async ({ page }) => {
    await open(page, { hangThresholdMs: 1_000 });

    await page.locator("#hang-2s").click();

    await waitForHangs(collector);
  });

  test("a freeze while the page loads is caught", async ({ page }) => {
    // The playground blocks for 3 s right after init, before React renders.
    await open(page, {}, { gcblock: "3000" });
    test.skip(
      !(await hasLongAnimationFrames(page)),
      "the timer probe starts after load; Long Animation Frames keeps the frames from before (Chromium)"
    );
    // The interaction the SDK waits for before it sends.
    await page.getByText("Console Log").click();

    const [hang] = await waitForHangs(collector);
    expect(hang!.attributes!["error_metadata.hang_duration_ms"] as number).toBeGreaterThanOrEqual(3_000);
  });

  test("options.errors.ignore can leave AppHang out", async ({ page }) => {
    await open(page, { errors: { ignore: ["AppHang"] } });

    await page.locator("#hang-3s").click();

    await expectNoHang(page, collector);
  });

  test("enabledEvents without hangs sends none", async ({ page }) => {
    await open(page, { enabledEvents: WITHOUT_HANGS });

    await page.locator("#hang-3s").click();

    await expectNoHang(page, collector);
  });

  test("an error thrown in a click handler is still reported in full", async ({ page }) => {
    // The SDK wraps callbacks only in a browser without Long Animation Frames;
    // either way, the error arrives with its message and frames.
    await open(page);

    await page.getByText("Throw Error").click();

    await expect
      .poll(() => exceptionsOfType(collector.batches, "Error").length, { timeout: 10_000 })
      .toBeGreaterThan(0);
    const [{ event }] = exceptionsOfType(collector.batches, "Error");
    expect(event.attributes).toMatchObject({ error_message: "This is a simulated error!", error_handled: false });
    expect(frameOf(event)?.filename).toMatch(BUNDLE);
  });
});
