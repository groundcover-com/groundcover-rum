import { expect, test, type Page } from "@playwright/test";
import { eventsOf, playgroundUrl, startCollector, type Collector, type ReceivedEvent } from "./collector";

/**
 * INP carries what caused it: the element, the kind of input, the three phases
 * (input delay, processing, presentation) and, where the browser has Long
 * Animation Frames, the scripts that ran longest. The other web vitals keep
 * the shape they had.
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

test("INP says which element was slow, how its time was spent, and which scripts ran", async ({ page }) => {
  await page.goto(playgroundUrl(collector));
  await expect(page.getByText("groundcover SDK Playground")).toBeVisible();
  test.skip(
    !(await page.evaluate(() => "PerformanceEventTiming" in window && "interactionId" in PerformanceEventTiming.prototype)),
    "this browser doesn't report interactions, so there's no INP"
  );
  const longAnimationFrames = await page.evaluate(
    () => PerformanceObserver.supportedEntryTypes?.includes("long-animation-frame") ?? false
  );

  // The handler blocks for 300 ms, then React re-renders.
  await page.locator("#slow-click").click();
  await expect(page.locator("#slow-click")).toContainText("(1)");
  await interactionSettled(page);
  await page.goto("about:blank");

  await expect.poll(() => vital("INP"), { message: "INP should arrive", timeout: 15_000 }).toBeTruthy();
  const attributes = vital("INP")!.attributes!;
  expect(attributes.performance_metric_value).toBeGreaterThanOrEqual(300);
  expect(attributes[`${ATTRIBUTION}interaction_target`]).toContain("#slow-click");
  expect(attributes[`${ATTRIBUTION}interaction_type`]).toBe("pointer");
  for (const phase of ["input_delay_ms", "processing_duration_ms", "presentation_delay_ms"]) {
    expect(attributes[`${ATTRIBUTION}${phase}`], phase).toEqual(expect.any(Number));
  }
  // The handler's 300 ms is processing time.
  expect(attributes[`${ATTRIBUTION}processing_duration_ms`]).toBeGreaterThanOrEqual(250);
  expect(attributes[`${ATTRIBUTION}load_state`]).toEqual(expect.any(String));

  const scripts = attributes[`${ATTRIBUTION}scripts`] as Array<Record<string, unknown>> | undefined;
  if (!longAnimationFrames) {
    expect(scripts, "no scripts without Long Animation Frames").toBeUndefined();
    return;
  }
  expect(scripts?.length).toBeGreaterThan(0);
  // Flattened on the wire: each script's keys carry its index.
  const first = scripts![0]!;
  expect(first[`${ATTRIBUTION}scripts[0].invoker_type`]).toBe("event-listener");
  expect(first[`${ATTRIBUTION}scripts[0].duration_ms`]).toBeGreaterThanOrEqual(250);
  expect(first[`${ATTRIBUTION}scripts[0].source_url`]).toMatch(/\/assets\/index-[^/]*\.js$/);
});

test("the other web vitals keep their shape, with no attribution", async ({ page }) => {
  await page.goto(playgroundUrl(collector));
  await expect(page.getByText("groundcover SDK Playground")).toBeVisible();
  // A click is the interaction the SDK waits for before it sends anything.
  await page.locator("#slow-click").click();
  await page.goto("about:blank");

  await expect.poll(() => vital("TTFB"), { message: "TTFB should arrive", timeout: 15_000 }).toBeTruthy();
  const others = vitals().filter((event) => event.attributes?.performance_metric_name !== "INP");
  expect(others.length).toBeGreaterThan(0);
  for (const event of others) {
    expect(event.attributes).toMatchObject({
      performance_metric_name: expect.any(String),
      performance_metric_value: expect.any(Number),
      performance_metric_id: expect.any(String),
    });
    const keys = Object.keys(event.attributes ?? {});
    expect(keys.filter((key) => key.startsWith("performance_metric_attribution")), event.attributes?.performance_metric_name).toEqual([]);
  }
});
