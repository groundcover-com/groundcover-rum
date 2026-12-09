import { expect, type BrowserContext, type Page } from "@playwright/test";
import {
  exceptionsOfType,
  FLUSH_EACH,
  openPlayground,
  sendSentinel as sendSentinelTo,
  type Collector,
  type ReceivedBatch,
  type ReceivedEvent,
} from "./collector";

// Shared by the page crash specs: see page-crash.spec.ts for what they cover
// and how a death is simulated.
export const APP_PREFIX = "gc_rum_page:playground:";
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
  visible: boolean;
  lastSeenAt: number;
};

/** The specs' helpers, bound to the collector the current test runs. */
export function crashHelpers(current: () => Collector) {
  const open = (page: Page, options: Record<string, unknown> = {}, extra: Record<string, string> = {}): Promise<void> =>
    openPlayground(page, current(), { ...FLUSH_EACH, ...options }, extra);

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

  // The same, by a reload: what a user does with a crashed tab.
  async function dieByReload(page: Page): Promise<void> {
    await page.evaluate(() => {
      (window as unknown as { __gcDie?: boolean }).__gcDie = true;
    });
    await page.reload();
  }

  // A dead page's snapshot, written straight into storage: no page holds its lock.
  async function seed(page: Page, pageId: string, overrides: Record<string, unknown> = {}): Promise<void> {
    await page.evaluate(
      ({ key, snapshot }) => localStorage.setItem(key, JSON.stringify(snapshot)),
      {
        key: APP_PREFIX + pageId,
        snapshot: {
          pageId,
          session: { session_id: "seeded-session", session_start_time: 1, user: {} },
          view: { path: "/", url: "http://localhost/", title: "Seeded" },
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
  const sendSentinel = (page: Page, name: string): Promise<void> => sendSentinelTo(page, current(), name);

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

  // A page of the app that stays open through the test: what shows the browser
  // kept running. Returns how to tell another page's snapshot from its own.
  async function sibling(context: BrowserContext): Promise<(snapshot: Snapshot) => boolean> {
    const page = await newTab(context);
    const { pageId } = await ownSnapshot(page);
    return (snapshot) => snapshot.pageId !== pageId;
  }

  return { open, snapshots, ownSnapshot, sessionId, die, dieByReload, seed, crashes, waitForCrashes, sendSentinel, expectNoCrash, newTab, sibling };
}
