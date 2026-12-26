import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SESSION_INACTIVITY_TIMEOUT_MS } from "@groundcover/rum-core/config/constants";

const record = vi.fn(() => vi.fn());
vi.mock("@rrweb/record", () => ({ record }));

let sdk: typeof import("../index").default;
let source: typeof import("./replay-source");

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  record.mockClear();
  sdk = (await import("../slim")).default;
  source = await import("./replay-source");
  sdk.init({ appId: "replay-test", options: { enabledEvents: ["replay"] } });
});

afterEach(() => {
  sdk.logger.manager?.destroy();
  vi.doUnmock("./listeners/session-replay-listener");
  vi.restoreAllMocks();
  vi.useRealTimers();
  sessionStorage.clear();
  delete window.groundcover;
});

function startWhileLoading() {
  let release!: () => void;
  const download = new Promise<void>((resolve) => { release = resolve; });
  vi.doMock("./listeners/session-replay-listener", async (importOriginal) => {
    await download;
    return importOriginal();
  });

  const load = vi.spyOn(source, "loadReplayListener");
  sdk.startReplayRecording();
  expect(load).toHaveBeenCalledOnce();
  expect(record).not.toHaveBeenCalled();
  return () => {
    release();
    return load.mock.results[0]!.value;
  };
}

it("shares the download across starts and starts synchronously once loaded", async () => {
  expect(source.getReplayListener()).toBeUndefined();
  const finish = startWhileLoading();
  sdk.startReplayRecording();
  sdk.startReplayRecording();
  const loads = vi.mocked(source.loadReplayListener).mock.results;
  expect(new Set(loads.map(({ value }) => value)).size).toBe(1);
  await finish();
  expect(record).toHaveBeenCalledOnce();

  sdk.stopReplayRecording();
  sdk.startReplayRecording();
  expect(record).toHaveBeenCalledTimes(2);
});

it("honors a stop during download even after user input", async () => {
  const finish = startWhileLoading();
  sdk.stopReplayRecording();
  await finish();
  window.dispatchEvent(new Event("pointerdown"));
  expect(record).not.toHaveBeenCalled();
});

it("honors a new start after a stop during the same download", async () => {
  const finish = startWhileLoading();
  sdk.stopReplayRecording();
  sdk.startReplayRecording();
  await finish();
  expect(record).toHaveBeenCalledOnce();
});

it("does not start after teardown", async () => {
  const finish = startWhileLoading();
  sdk.logger.manager!.destroy();
  await finish();
  expect(record).not.toHaveBeenCalled();
});

it("preserves a pending start when user input rotates the session during loading", async () => {
  const previousId = sdk.getSessionId();
  const finish = startWhileLoading();
  window.dispatchEvent(new Event("pointerdown"));
  vi.advanceTimersByTime(SESSION_INACTIVITY_TIMEOUT_MS);
  window.dispatchEvent(new Event("pointerdown"));
  const currentId = sdk.getSessionId();
  expect(currentId).not.toBe(previousId);
  expect(record).not.toHaveBeenCalled();

  await finish();
  expect(record).toHaveBeenCalledOnce();
  expect(sdk.getSessionId()).toBe(currentId);
});

it("rotates a stale session before recording and re-arms idle pause after loading", async () => {
  const previousId = sdk.getSessionId();
  const finish = startWhileLoading();
  window.dispatchEvent(new Event("pointerdown"));
  vi.advanceTimersByTime(SESSION_INACTIVITY_TIMEOUT_MS);
  expect(record).not.toHaveBeenCalled();

  let recordingId: string | undefined;
  const stop = vi.fn();
  record.mockImplementationOnce(() => {
    recordingId = sdk.getSessionId();
    return stop;
  });
  await finish();
  expect(recordingId).toBe(sdk.getSessionId());
  expect(recordingId).not.toBe(previousId);
  vi.advanceTimersByTime(SESSION_INACTIVITY_TIMEOUT_MS);
  expect(stop).toHaveBeenCalledOnce();
});

it("applies privacy changes made during the download", async () => {
  const finish = startWhileLoading();
  sdk.updateConfig({ options: { privacy: { level: "mask-all" } } });
  await finish();
  expect(record).toHaveBeenCalledWith(expect.objectContaining({ maskTextSelector: "*" }));
});

it("allows an explicit retry after the import fails", async () => {
  vi.doMock("./listeners/session-replay-listener", () => { throw new Error("offline"); });
  sdk.startReplayRecording();
  await expect(source.loadReplayListener()).rejects.toThrow();
  vi.doUnmock("./listeners/session-replay-listener");
  window.dispatchEvent(new Event("pointerdown"));
  expect(record).not.toHaveBeenCalled();
  sdk.startReplayRecording();
  await source.loadReplayListener();
  expect(record).toHaveBeenCalledOnce();
});

it("loads a CommonJS recorder exposed under the default export", async () => {
  vi.doMock("./listeners/session-replay-listener", async (importOriginal) => ({
    default: await importOriginal(),
  }));
  sdk.startReplayRecording();
  await source.loadReplayListener();
  expect(record).toHaveBeenCalledOnce();
});

it("importing the default build after slim shares the SDK and enables synchronous replay", async () => {
  const bundled = (await import("../index")).default;
  expect(bundled).toBe(sdk);
  expect(record).not.toHaveBeenCalled();
  bundled.startReplayRecording();
  expect(record).toHaveBeenCalledOnce();
});
