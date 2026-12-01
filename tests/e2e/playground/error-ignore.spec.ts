import { expect, test, type Page } from "@playwright/test";
import PlaygroundPage from "./playground.page";
import { EventType, collectedEvents, trackRumBatches } from "./utils";

/**
 * `options.errors.ignore` against the playground's error buttons:
 * - "Throw Error" throws `new Error("This is a simulated error!")` uncaught,
 * - "Error Loop" throws `new Error("Unable to decode file")` 50 times uncaught,
 * - "Capture Sensitive Error" calls captureException with
 *   "auth failed token=secret123 for user bob", sent masked as
 *   "auth failed token=[REDACTED] for user bob".
 *
 * Each test triggers what should be left out first and a control error last,
 * so once the control arrives, anything left out would have arrived with it or
 * before it: absence is asserted without waiting on a timer.
 *
 * page.clock drives the timers: the batch heartbeat sends the batch.
 */
const BATCH_TIMEOUT_MS = 10_000; // SDK default transport.batchTimeout
// All match apps/playground/src/App.tsx.
const SIMULATED_ERROR = "This is a simulated error!";
const ERROR_LOOP_MESSAGE = "Unable to decode file";
const SENSITIVE_ERROR_PREFIX = "auth failed";

function playgroundUrl(override?: Record<string, unknown>): string {
  const base = process.env.PLAYGROUND_URL || "http://localhost:4173";
  return override ? `${base}/?gcp=${btoa(JSON.stringify(override))}` : base;
}

async function openPlayground(page: Page, override?: Record<string, unknown>): Promise<any[]> {
  await page.clock.install({ time: new Date() });
  const batches = trackRumBatches(page);
  await page.goto(playgroundUrl(override));
  // Clicks, so the presence gate is open. Its "Update Config" sets other
  // options at runtime, which must leave `errors.ignore` as it is.
  await new PlaygroundPage(page).validatePage();
  return batches;
}

function sentMessages(batches: any[]): string[] {
  return collectedEvents(batches, EventType.EXCEPTION).map((event) => event.attributes?.error_message);
}

// Sends what is buffered and waits until the control error has arrived.
async function sendUntil(page: Page, batches: any[], message: string): Promise<void> {
  await page.clock.runFor(BATCH_TIMEOUT_MS + 1_000);
  await expect.poll(() => sentMessages(batches)).toContain(message);
}

async function setIgnore(page: Page, ignore: Array<string | { regexp: string; flags?: string }>): Promise<void> {
  // A RegExp can't cross into the page, so it is rebuilt there.
  await page.evaluate((patterns) => {
    window.groundcover?.updateConfig({
      options: {
        errors: {
          ignore: patterns.map((p) => (typeof p === "string" ? p : new RegExp(p.regexp, p.flags))),
        },
      },
    });
  }, ignore);
}

test.describe("RUM SDK | Ignoring errors", () => {
  test("a string set at init leaves out uncaught errors that contain it, and sends the rest", async ({ page }) => {
    const batches = await openPlayground(page, { errors: { ignore: ["decode file"] } });
    const playground = new PlaygroundPage(page);

    await playground.triggerErrorLoop();
    await playground.throwError();
    await sendUntil(page, batches, SIMULATED_ERROR);

    expect(sentMessages(batches)).not.toContain(ERROR_LOOP_MESSAGE);
  });

  test("a RegExp set at runtime matches the type and message, and clearing it sends errors again", async ({
    page,
  }) => {
    const batches = await openPlayground(page);
    const playground = new PlaygroundPage(page);

    await setIgnore(page, [{ regexp: "^Error: unable to decode", flags: "i" }]);
    await playground.triggerErrorLoop();
    await playground.throwError();
    await sendUntil(page, batches, SIMULATED_ERROR);
    expect(sentMessages(batches)).not.toContain(ERROR_LOOP_MESSAGE);

    await setIgnore(page, []);
    await playground.triggerErrorLoop();
    await sendUntil(page, batches, ERROR_LOOP_MESSAGE);
  });

  test("a message copied from groundcover, masked, leaves out captureException", async ({ page }) => {
    const batches = await openPlayground(page, {
      errors: { ignore: ["auth failed token=[REDACTED] for user bob"] },
    });
    const playground = new PlaygroundPage(page);

    await playground.captureSensitiveError();
    await playground.throwError();
    await sendUntil(page, batches, SIMULATED_ERROR);

    expect(sentMessages(batches).filter((message) => message?.startsWith(SENSITIVE_ERROR_PREFIX))).toEqual([]);
  });

  test("without patterns, the same errors are sent", async ({ page }) => {
    const batches = await openPlayground(page);
    const playground = new PlaygroundPage(page);

    await playground.triggerErrorLoop();
    await playground.captureSensitiveError();
    await playground.throwError();
    await sendUntil(page, batches, SIMULATED_ERROR);

    const messages = sentMessages(batches);
    expect(messages).toContain(ERROR_LOOP_MESSAGE);
    expect(messages.some((message) => message?.startsWith(SENSITIVE_ERROR_PREFIX))).toBe(true);
  });
});
