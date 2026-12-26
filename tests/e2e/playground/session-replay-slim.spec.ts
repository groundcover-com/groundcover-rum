import { expect, test } from "@playwright/test";
import PlaygroundPage from "./playground.page";
import { collectRumBatches, RRWEB_FULL_SNAPSHOT, unpackReplayEvents } from "./utils";

const BASE = process.env.PLAYGROUND_URL || "http://localhost:4173";

test("Slim loads the recorder on start and sends a full snapshot", async ({ page }) => {
  const batches = collectRumBatches(page);
  await page.goto(`${BASE}/slim.html`);
  const playground = new PlaygroundPage(page);

  await Promise.all([
    page.waitForRequest((request) => request.resourceType() === "script"),
    playground.startSessionReplay(),
  ]);
  await playground.stopSessionReplay();

  await expect.poll(() => {
    const snapshot = unpackReplayEvents(batches).find((frame) => frame.type === RRWEB_FULL_SNAPSHOT);
    return JSON.stringify(snapshot);
  }).toContain("Start Recording");
});
