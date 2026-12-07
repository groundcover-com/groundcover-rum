import { test } from "@playwright/test";
import { startCollector, type Collector } from "./collector";
import { crashHelpers, DIE_HOOK } from "./page-crash-harness";

/**
 * The page crash case that needs the back/forward cache, which Playwright
 * turns off and its Chromium headless shell lacks. It runs on the full
 * Chromium build in its new headless mode. Firefox and WebKit skip it:
 * Playwright's builds of both never cache a page.
 *
 * Prerendering isn't covered end to end: Chromium turns it off while a
 * DevTools client is attached ("PrerenderingDisabledByDevTools"), as Playwright
 * always is. The unit tests cover the wait for activation.
 */
test.use({
  channel: async ({ browserName }, use) => use(browserName === "chromium" ? "chromium" : undefined),
  launchOptions: async ({ browserName }, use) =>
    use(browserName === "chromium" ? { ignoreDefaultArgs: ["--disable-back-forward-cache"] } : {}),
});

let collector: Collector;
const { open, ownSnapshot, expectNoCrash, newTab } = crashHelpers(() => collector);

test.beforeEach(async ({ context }) => {
  collector = await startCollector();
  await context.addInitScript(DIE_HOOK);
});

test.afterEach(async () => {
  await collector.close();
});

test.describe("RUM SDK | Page crashes, with the back/forward cache on (Chromium)", () => {
  test("a page restored from the back/forward cache isn't a crash, and records itself again", async ({ page, context, browserName }) => {
    test.skip(browserName !== "chromium", "Playwright's Firefox and WebKit don't use the back/forward cache");
    await open(page);
    const first = await ownSnapshot(page);
    await open(page, { n: 2 });
    // A page restored from the cache fires no load event.
    await page.goBack({ waitUntil: "commit" });
    await page.waitForTimeout(500);
    const restored = await page.evaluate(() => (window as unknown as { __gcRestored?: boolean }).__gcRestored === true);
    test.skip(!restored, "this build didn't cache the page");

    await ownSnapshot(page, (snapshot) => snapshot.pageId === first.pageId);
    const second = await newTab(context);
    await expectNoCrash(second);
  });
});
