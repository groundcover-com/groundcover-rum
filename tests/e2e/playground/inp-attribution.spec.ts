import { expect, test, type Page } from "@playwright/test";
import {
  eventsOf,
  hasLongAnimationFrames,
  openPlayground,
  startCollector,
  type Collector,
  type ReceivedEvent,
} from "./collector";

/**
 * INP carries what caused it: the control and the page it was on (as they were
 * at the input, even when the click navigates or removes the control), when it
 * started, the kind of input, the three phases (input delay, processing,
 * presentation) and, with Long Animation Frames, the script that ran longest.
 *
 * web-vitals reports INP when the page is hidden, so each spec leaves the page;
 * the SDK sends what it holds on the way out, with keepalive. The collector
 * stub records what arrived.
 *
 * web-vitals reads an interaction in an idle callback, and a page hidden before
 * that callback runs reports no INP. So after the click a spec waits until the
 * page has the click's timing entry (web-vitals got it in an earlier task, and
 * queued its idle callback then), then for an idle callback of its own, which
 * runs after web-vitals'.
 */
const ATTRIBUTION = "performance_metric_attribution.";

let collector: Collector;
test.beforeEach(async () => {
  collector = await startCollector();
});
test.afterEach(async () => {
  await collector.close();
});

const interactionSettled = (page: Page): Promise<unknown> =>
  page.evaluate(async () => {
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(resolve, 5_000);
      new PerformanceObserver((list, observer) => {
        if (list.getEntries().some((entry) => (entry as PerformanceEventTiming & { interactionId?: number }).interactionId)) {
          observer.disconnect();
          clearTimeout(timeout);
          resolve();
        }
      }).observe({ type: "event", buffered: true, durationThreshold: 16 } as PerformanceObserverInit);
    });
    await new Promise((resolve) => (window.requestIdleCallback ?? setTimeout)(resolve));
  });

const vitals = (): ReceivedEvent[] => eventsOf(collector.batches, "performance");
const vital = (name: string): ReceivedEvent | undefined =>
  vitals().find((event) => event.attributes?.performance_metric_name === name);

test("INP says which element was slow and how its time was spent", async ({ page }) => {
  await openPlayground(page, collector);
  test.skip(
    !(await page.evaluate(() => "PerformanceEventTiming" in window && "interactionId" in PerformanceEventTiming.prototype)),
    "this browser doesn't report interactions, so there's no INP"
  );

  const frames = await hasLongAnimationFrames(page);
  const path = new URL(page.url()).pathname;
  const before = Date.now();

  // The handler blocks for 300 ms, then React re-renders.
  await page.locator("#slow-click").click();
  await expect(page.locator("#slow-click")).toContainText("(1)");
  await interactionSettled(page);
  const after = Date.now();
  // INP is sent from the next page; the attribution keeps the click's.
  await page.goto("about:blank");

  await expect.poll(() => vital("INP"), { message: "INP should arrive", timeout: 15_000 }).toBeTruthy();
  const attributes = vital("INP")!.attributes!;
  expect(attributes.performance_metric_value).toBeGreaterThanOrEqual(300);
  expect(attributes[`${ATTRIBUTION}interaction_target`]).toBe("#slow-click");
  expect(attributes[`${ATTRIBUTION}interaction_target_role`]).toBe("button");
  expect(attributes[`${ATTRIBUTION}interaction_target_name`]).toMatch(/^Slow Click/);
  expect(attributes[`${ATTRIBUTION}interaction_path`]).toBe(path);
  const startedAt = attributes[`${ATTRIBUTION}interaction_started_at`] as number;
  expect(startedAt).toBeGreaterThanOrEqual(before - 1_000);
  expect(startedAt).toBeLessThanOrEqual(after);
  expect(attributes[`${ATTRIBUTION}interaction_type`]).toBe("pointer");
  for (const phase of ["input_delay_ms", "processing_duration_ms", "presentation_delay_ms"]) {
    expect(attributes[`${ATTRIBUTION}${phase}`], phase).toEqual(expect.any(Number));
  }
  // The handler's 300 ms is processing time.
  expect(attributes[`${ATTRIBUTION}processing_duration_ms`]).toBeGreaterThanOrEqual(250);
  expect(attributes[`${ATTRIBUTION}load_state`]).toEqual(expect.any(String));
  if (frames) {
    expect(attributes).toMatchObject({
      [`${ATTRIBUTION}longest_script.subpart`]: "processing-duration",
      [`${ATTRIBUTION}longest_script.source_url`]: expect.stringMatching(/\/assets\/index-[^/]*\.js$/),
    });
    expect(attributes[`${ATTRIBUTION}longest_script.duration_ms`]).toBeGreaterThanOrEqual(250);
  }
});

test("INP keeps the control and page of a click that navigates and removes the control", async ({ page }) => {
  await openPlayground(page, collector);
  test.skip(
    !(await page.evaluate(() => "PerformanceEventTiming" in window && "interactionId" in PerformanceEventTiming.prototype)),
    "this browser doesn't report interactions, so there's no INP"
  );
  const path = new URL(page.url()).pathname;
  // A menu item, say: slow, then it changes the route and goes away.
  await page.evaluate(() => {
    const item = document.createElement("button");
    item.id = "slow-nav";
    item.textContent = "Open traces";
    item.addEventListener("click", () => {
      const end = performance.now() + 300;
      while (performance.now() < end) {}
      history.pushState(null, "", "/moved-on");
      item.remove();
    });
    document.body.appendChild(item);
  });

  await page.locator("#slow-nav").click();
  await expect(page.locator("#slow-nav")).toHaveCount(0);
  await interactionSettled(page);
  await page.goto("about:blank");

  await expect.poll(() => vital("INP"), { message: "INP should arrive", timeout: 15_000 }).toBeTruthy();
  expect(vital("INP")!.attributes).toMatchObject({
    [`${ATTRIBUTION}interaction_target`]: "#slow-nav",
    [`${ATTRIBUTION}interaction_target_role`]: "button",
    [`${ATTRIBUTION}interaction_target_name`]: "Open traces",
    [`${ATTRIBUTION}interaction_path`]: path,
  });
});
