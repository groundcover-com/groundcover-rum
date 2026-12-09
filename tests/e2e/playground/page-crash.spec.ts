import { expect, test } from "@playwright/test";
import { exceptionsOfType, FLUSH_EACH, playgroundUrl, startCollector, type Collector } from "./collector";
import { crashHelpers, DIE_HOOK, SETTLE_MS, WITHOUT_CRASHES } from "./page-crash-harness";
/**
 * Pages that crashed while visible, reported as `PageCrash` on the next page
 * load when the browser provably kept running.
 *
 * Each live page keeps a snapshot in localStorage and holds a Web Lock named
 * after its page id. A page that leaves deletes its snapshot and lets the lock
 * go; a page that dies leaves the snapshot, and the browser lets the lock go.
 * The next load of the app reports a snapshot whose lock nobody holds when it
 * can show the browser kept running: it is a reload in the dead page's tab, or
 * a sibling page that was open at the time still is.
 *
 * Harness notes:
 * - "Dies" is simulated where a real death can't be: the spec stops the SDK's
 *   beforeunload, pagehide and visibilitychange handlers (see DIE_HOOK), then
 *   reloads or navigates. The page goes without leaving, as a crashed one does: its
 *   snapshot stays, and the browser lets its lock go.
 * - Real deaths where Playwright allows them: a renderer crash
 *   (chrome://crash, Chromium only) and closing a page frozen in a loop.
 * - A seeded snapshot (written straight into localStorage, with no page
 *   holding its lock) stands for a dead page in the edge cases.
 * - The crash goes in a batch of its own, under the dead page's envelope.
 */
let collector: Collector;
const { open, snapshots, ownSnapshot, sessionId, die, dieByReload, seed, crashes, waitForCrashes, sendSentinel, expectNoCrash, newTab, sibling } =
  crashHelpers(() => collector);

test.beforeEach(async ({ context }) => {
  collector = await startCollector();
  await context.addInitScript(DIE_HOOK);
});

test.afterEach(async () => {
  await collector.close();
});

test.describe("RUM SDK | Page crashes", () => {
  test("a page that dies in its tab is reported when the tab is reloaded", async ({ page }) => {
    await open(page);
    const shown = await ownSnapshot(page);
    // The user's input records the page again, within 5 s.
    await page.getByText("Console Log").click();
    const dead = await ownSnapshot(page, (snapshot) => snapshot.lastSeenAt > shown.lastSeenAt);
    const deadSession = await sessionId(page);

    await dieByReload(page);
    await expect(page.getByText("groundcover SDK Playground")).toBeVisible();

    const [{ event, batch }, ...rest] = await waitForCrashes();
    expect(rest).toHaveLength(0);
    // Its own batch, under the dead page's session.
    expect(batch.events).toHaveLength(1);
    expect(batch.sessionAttributes?.session_id).toBe(deadSession);
    expect(event.attributes).toMatchObject({
      error_type: "PageCrash",
      error_handled: false,
      error_message: "The page stopped while visible",
      error_fingerprint: "PageCrash",
      "error_metadata.fatal": true,
      "error_metadata.detector": "next-load",
      "error_metadata.proof": "same-tab",
      "error_metadata.crash_report_id": dead.pageId,
      location: { path: "/" },
    });
    expect(event.timestamp).toBe(dead.lastSeenAt * 1e6);
    // Reported once: its snapshot is gone, this page's is there.
    const left = await snapshots(page);
    expect(left.map((snapshot) => snapshot.pageId)).not.toContain(dead.pageId);
  });

  test("a renderer crash is reported on the next visit while another page of the app is open, under the dead page's session", async ({ page, context, browserName }) => {
    test.skip(browserName !== "chromium", "only Chromium has a URL that crashes the renderer");
    const notSibling = await sibling(context);
    await open(page);
    const dead = await ownSnapshot(page, notSibling);
    const deadSession = await sessionId(page);

    await page.goto("chrome://crash").catch(() => {});

    const next = await newTab(context);
    const [{ event, batch }] = await waitForCrashes();
    expect(event.attributes).toMatchObject({ "error_metadata.crash_report_id": dead.pageId, "error_metadata.proof": "sibling" });
    expect(batch.sessionAttributes?.session_id).toBe(deadSession);
    expect(batch.sessionAttributes?.session_id).not.toBe(await sessionId(next));
  });

  test("a frozen page that's closed is reported in a new tab while another page of the app is open, under its own session", async ({ page, context, browserName }) => {
    const notSibling = await sibling(context);
    await open(page);
    const dead = await ownSnapshot(page, notSibling);
    const deadSession = await sessionId(page);

    if (browserName === "chromium") {
      // Frozen for good, then closed: Chromium ends the page's process.
      await page.evaluate(() => {
        setTimeout(() => {
          for (;;) {
            // frozen
          }
        }, 0);
      });
      await page.close({ runBeforeUnload: false });
    } else {
      // Simulated. Firefox stops a closed page's frozen script and then runs
      // its leave handlers, so it leaves normally; WebKit keeps the script,
      // and its lock, running past 20 s. Neither is a death a later load can
      // see (a known limit).
      await die(page);
    }

    const next = await newTab(context);
    const [{ event, batch }] = await waitForCrashes();
    expect(event.attributes).toMatchObject({ "error_metadata.crash_report_id": dead.pageId, "error_metadata.proof": "sibling" });
    expect(batch.sessionAttributes?.session_id).toBe(deadSession);
    expect(batch.sessionAttributes?.session_id).not.toBe(await sessionId(next));
  });

  test("a dead page found from a new tab, with no other page open, isn't reported: the browser may have quit", async ({ page, context }) => {
    await open(page);
    const dead = await ownSnapshot(page);
    await die(page);

    const next = await newTab(context);
    await expectNoCrash(next);
    // Kept, for the dead page's own tab to settle.
    expect((await snapshots(next)).map((snapshot) => snapshot.pageId)).toContain(dead.pageId);
  });

  test("a dead page whose tab reaches the app again by a navigation isn't reported: only a reload shows the tab crashed", async ({ page }) => {
    await open(page);
    const dead = await ownSnapshot(page);

    await die(page, playgroundUrl(collector, FLUSH_EACH));
    await expect(page.getByText("groundcover SDK Playground")).toBeVisible();
    await expectNoCrash(page);
    expect((await snapshots(page)).map((snapshot) => snapshot.pageId)).not.toContain(dead.pageId);
  });

  test("a dead page whose tab loads it again from its history, as a restored session does, isn't reported", async ({ page }) => {
    await open(page);
    const dead = await ownSnapshot(page);
    await die(page);

    await page.goBack();
    await expect(page.getByText("groundcover SDK Playground")).toBeVisible();
    await expectNoCrash(page);
    expect((await snapshots(page)).map((snapshot) => snapshot.pageId)).not.toContain(dead.pageId);
  });

  test("leaving a page normally is never a crash", async ({ page }) => {
    await open(page);
    const first = await ownSnapshot(page);
    // Another page of the app, then a reload.
    await open(page, { n: 2 });
    await page.reload();
    await expect(page.getByText("groundcover SDK Playground")).toBeVisible();

    await expectNoCrash(page);
    expect((await snapshots(page)).map((snapshot) => snapshot.pageId)).not.toContain(first.pageId);
  });

  test("a page that died hidden isn't reported, and its snapshot is deleted", async ({ page }) => {
    await open(page);
    const first = await ownSnapshot(page);
    // A tab switch, simulated: Playwright can't hide a page.
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    });
    await ownSnapshot(page, (snapshot) => snapshot.pageId === first.pageId && !snapshot.visible);

    await die(page, playgroundUrl(collector, FLUSH_EACH));
    await expect(page.getByText("groundcover SDK Playground")).toBeVisible();
    await expectNoCrash(page);
    expect((await snapshots(page)).map((snapshot) => snapshot.pageId)).not.toContain(first.pageId);
  });

  test("another tab that's still open isn't reported", async ({ page, context }) => {
    await open(page);
    const first = await ownSnapshot(page);
    const second = await newTab(context);
    await expectNoCrash(second);
    expect((await snapshots(second)).map((snapshot) => snapshot.pageId)).toContain(first.pageId);
  });

  test("a hung tab isn't reported, and its AppHang is sent when it recovers", async ({ page, context }) => {
    await open(page);
    await page.getByText("Console Log").click();
    await ownSnapshot(page);
    // Busy for 8 s, while another tab loads the app.
    await page.evaluate(() => {
      setTimeout(() => {
        const end = performance.now() + 8_000;
        while (performance.now() < end) {
          // busy
        }
      }, 0);
    });

    const second = await newTab(context);
    await expectNoCrash(second);
    await expect
      .poll(() => exceptionsOfType(collector.batches, "AppHang").length, { message: "the hung tab's AppHang", timeout: 20_000 })
      .toBeGreaterThanOrEqual(1);
    expect(crashes()).toHaveLength(0);
  });

  test("a popup doesn't report the page that opened it", async ({ page }) => {
    await open(page);
    await ownSnapshot(page);
    const [popup] = await Promise.all([page.waitForEvent("popup"), page.locator("#open-popup").click()]);
    await expect(popup.getByText("groundcover SDK Playground")).toBeVisible();
    await expectNoCrash(popup);
  });

  test("two tabs opened together send one PageCrash", async ({ page, context }) => {
    const notSibling = await sibling(context);
    await open(page);
    const dead = await ownSnapshot(page, notSibling);
    await die(page);

    const [first, second] = await Promise.all([context.newPage(), context.newPage()]);
    await Promise.all([open(first), open(second)]);
    await waitForCrashes();
    await first.waitForTimeout(SETTLE_MS);
    for (const [index, tab] of [first, second].entries()) {
      await tab.getByText("Console Log").click();
      await sendSentinel(tab, `settled-${index}`);
    }
    expect(crashes().map(({ event }) => event.attributes!["error_metadata.crash_report_id"])).toEqual([dead.pageId]);
  });

  test("a crash the collector refused is sent again on the next load, with the same id", async ({ page }) => {
    await open(page);
    const dead = await ownSnapshot(page);

    collector.failNext(1);
    await dieByReload(page);
    await expect.poll(() => exceptionsOfType(collector.rejected, "PageCrash").length, { timeout: 15_000 }).toBe(1);
    expect(crashes()).toHaveLength(0);

    // This reload proves nothing itself: the proof was kept with the record.
    await page.reload();
    const [{ event }] = await waitForCrashes();
    expect(event.attributes).toMatchObject({ "error_metadata.crash_report_id": dead.pageId, "error_metadata.proof": "same-tab" });
  });

  test("beforeSend can drop a crash, and it isn't tried again", async ({ page, context }) => {
    const notSibling = await sibling(context);
    await open(page);
    const dead = await ownSnapshot(page, notSibling);
    await die(page);

    await open(page, { beforeSendName: "dropCrashes" });
    await expectNoCrash(page);
    expect((await snapshots(page)).map((snapshot) => snapshot.pageId)).not.toContain(dead.pageId);

    await open(page);
    await expectNoCrash(page);
  });

  test("a crash is reported, while another page of the app is open, when the new session isn't sampled", async ({ page, context }) => {
    const notSibling = await sibling(context);
    await open(page);
    const dead = await ownSnapshot(page, notSibling);
    await die(page);

    // A new tab: a new session, which this rate all but never samples.
    await newTab(context, { sessionSampleRate: 0.000001 });
    const [{ event }] = await waitForCrashes();
    expect(event.attributes).toMatchObject({ "error_metadata.crash_report_id": dead.pageId, "error_metadata.proof": "sibling" });
  });

  test("the snapshot keeps the user's id only, and drops it when the user is cleared", async ({ page }) => {
    await open(page);
    await page.evaluate(() => window.groundcover?.identifyUser({ id: "user-42", email: "someone@example.com" }));
    const own = await ownSnapshot(page, (snapshot) => snapshot.session.user?.id === "user-42");
    expect(JSON.stringify(own)).not.toContain("someone@example.com");

    await page.evaluate(() => window.groundcover?.updateConfig({ user: null }));
    await ownSnapshot(page, (snapshot) => JSON.stringify(snapshot.session.user) === "{}");
  });

  test("a same-origin iframe doesn't record or report", async ({ page }) => {
    // The top page leaves crashes out, so only the frame could act.
    await open(page, { enabledEvents: WITHOUT_CRASHES });
    await seed(page, "seeded-dead");
    const frameUrl = playgroundUrl(collector, FLUSH_EACH);
    await page.evaluate((src) => {
      const frame = document.createElement("iframe");
      frame.src = src;
      frame.id = "gc-frame";
      document.body.appendChild(frame);
    }, frameUrl);
    await expect(page.frameLocator("#gc-frame").getByText("groundcover SDK Playground")).toBeVisible();

    await expectNoCrash(page);
    expect((await snapshots(page)).map((snapshot) => snapshot.pageId)).toEqual(["seeded-dead"]);
  });

  test("with crashes left out of enabledEvents, nothing is recorded or reported", async ({ page }) => {
    await open(page, { enabledEvents: WITHOUT_CRASHES });
    await seed(page, "seeded-dead");
    await open(page, { enabledEvents: WITHOUT_CRASHES });
    await expectNoCrash(page);
    expect((await snapshots(page)).map((snapshot) => snapshot.pageId)).toEqual(["seeded-dead"]);
  });

  test("a snapshot older than 7 days is deleted unsent", async ({ page }) => {
    await open(page);
    await seed(page, "seeded-old", { lastSeenAt: Date.now() - 8 * 24 * 60 * 60 * 1_000 });
    await page.reload();
    await expect(page.getByText("groundcover SDK Playground")).toBeVisible();
    await expectNoCrash(page);
    expect((await snapshots(page)).map((snapshot) => snapshot.pageId)).not.toContain("seeded-old");
  });
});
