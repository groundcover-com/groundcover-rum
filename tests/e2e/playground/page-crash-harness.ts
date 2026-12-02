import { expect, type BrowserContext, type Page } from "@playwright/test";
import {
  eventsOf,
  exceptionsOfType,
  playgroundUrl,
  type Collector,
  type ReceivedBatch,
  type ReceivedEvent,
} from "./collector";

// Shared by the page crash specs: see page-crash.spec.ts for what they cover
// and how a death is simulated.
export const APP_PREFIX = "gc_rum_page:playground:";
export const FLUSH_EACH = { transport: { batchSize: 1 } };
export const SETTLE_MS = 2_000;
export const WITHOUT_CRASHES = ["dom", "exceptions", "logs", "pageload", "navigation", "performance", "network", "hangs"];

// Stops the SDK's leave handlers while `window.__gcDie` is set: capture
// listeners added before the SDK's, so they run first.
export const DIE_HOOK = () => {
  const stop = (event: Event) => {
    if ((window as unknown as { __gcDie?: boolean }).__gcDie) event.stopImmediatePropagation();
  };
  window.addEventListener("beforeunload", stop, true);
  window.addEventListener("pagehide", stop, true);
  document.addEventListener("visibilitychange", stop, true);
  // Set when the page comes back from the back/forward cache.
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) (window as unknown as { __gcRestored?: boolean }).__gcRestored = true;
  });
};

export type Snapshot = {
  pageId: string;
  session: { session_id: string; user?: Record<string, unknown> };
  lastAction?: { type: string; target: string };
  visible: boolean;
  lastSeenAt: number;
};

/** The specs' helpers, bound to the collector the current test runs. */
export function crashHelpers(current: () => Collector) {
  async function open(page: Page, options: Record<string, unknown> = {}, extra: Record<string, string> = {}): Promise<void> {
    await page.goto(playgroundUrl(current(), { ...FLUSH_EACH, ...options }, extra));
    await expect(page.getByText("groundcover SDK Playground")).toBeVisible();
  }

  const snapshots = (page: Page): Promise<Snapshot[]> =>
    page.evaluate(
      (prefix) =>
        Object.keys(localStorage)
          .filter((key) => key.startsWith(prefix))
          .map((key) => JSON.parse(localStorage.getItem(key)!)),
      APP_PREFIX
    );

  async function ownSnapshot(page: Page, where: (snapshot: Snapshot) => boolean = () => true): Promise<Snapshot> {
    let found: Snapshot | undefined;
    await expect
      .poll(async () => (found = (await snapshots(page)).find(where)), { message: "the page should record itself", timeout: 10_000 })
      .toBeTruthy();
    return found!;
  }

  const sessionId = (page: Page): Promise<string> =>
    page.evaluate(() => (window.groundcover as unknown as { getSessionId(): string }).getSessionId());

  // The page goes without leaving: no snapshot deleted, no lock let go by it.
  async function die(page: Page, then = "about:blank"): Promise<void> {
    await page.evaluate(() => {
      (window as unknown as { __gcDie?: boolean }).__gcDie = true;
    });
    await page.goto(then);
  }

  // A dead page's snapshot, written straight into storage: no page holds its lock.
  async function seed(page: Page, pageId: string, overrides: Record<string, unknown> = {}): Promise<void> {
    await page.evaluate(
      ({ key, snapshot }) => localStorage.setItem(key, JSON.stringify(snapshot)),
      {
        key: APP_PREFIX + pageId,
        snapshot: {
          v: 1,
          pageId,
          session: { session_id: "seeded-session", session_start_time: 1, user: {} },
          view: { path: "/", url: "http://localhost/", title: "Seeded" },
          startedAt: Date.now() - 60_000,
          lastSeenAt: Date.now() - 5_000,
          visible: true,
          ...overrides,
        },
      }
    );
  }

  const crashes = (): Array<{ event: ReceivedEvent; batch: ReceivedBatch }> => exceptionsOfType(current().batches, "PageCrash");

  async function waitForCrashes(count = 1): Promise<Array<{ event: ReceivedEvent; batch: ReceivedBatch }>> {
    await expect.poll(() => crashes().length, { message: `${count} PageCrash should arrive`, timeout: 15_000 }).toBeGreaterThanOrEqual(count);
    return crashes();
  }

  // Whatever a page would have sent by now has arrived once its sentinel has.
  async function sendSentinel(page: Page, name: string): Promise<void> {
    await page.evaluate((event) => window.groundcover?.sendCustomEvent({ event, attributes: {} }), name);
    await expect
      .poll(() => eventsOf(current().batches, "custom").some((event) => event.attributes?.custom_event_name === name), {
        message: "the sentinel should arrive",
        timeout: 10_000,
      })
      .toBe(true);
  }

  async function expectNoCrash(page: Page): Promise<void> {
    await page.waitForTimeout(SETTLE_MS);
    // The interaction the SDK waits for before it sends its own events.
    await page.getByText("Console Log").click();
    await sendSentinel(page, `after-${Date.now()}`);
    expect(crashes(), "no PageCrash should be sent").toHaveLength(0);
  }

  async function newTab(context: BrowserContext, options: Record<string, unknown> = {}): Promise<Page> {
    const page = await context.newPage();
    await open(page, options);
    return page;
  }

  return { open, snapshots, ownSnapshot, sessionId, die, seed, crashes, waitForCrashes, sendSentinel, expectNoCrash, newTab };
}
