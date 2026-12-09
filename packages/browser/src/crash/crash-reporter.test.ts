import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigManager } from "@groundcover/rum-core/config/config-manager";
import { RandomIdGenerator } from "@groundcover/rum-core/common/id-generator";
import type { BatchRequest } from "@groundcover/rum-core/transporter/transporter";
import { FakeLockManager, installFakeLocks, settleLocks } from "../test-utils/fake-locks";
import { drainAsyncSends } from "../test-utils/pipeline";
import { CrashReporter, PAGE_CRASH } from "./crash-reporter";
import { MAX_SNAPSHOT_AGE_MS, PageSnapshotStore, type PageSnapshot } from "./page-snapshot-store";
import { pageLockName, reportLockName } from "./page-liveness";

const APP = "app-a";
const NOW = 1_700_000_000_000;
const VIEW = { path: "/checkout", url: "https://app.example.com/checkout", title: "Checkout" };

const dead = (pageId: string, overrides: Partial<PageSnapshot> = {}): PageSnapshot => ({
  pageId,
  session: { session_id: "dead-session", session_start_time: 5, user: { id: "u-1" }, "service.name": APP },
  view: VIEW,
  lastSeenAt: NOW - 10_000,
  visible: true,
  ...overrides,
});

type SentEvent = { type: string; timestamp: number; attributes: Record<string, unknown> };
type Sent = { endpoint: string; body: { sessionAttributes: Record<string, unknown>; events: SentEvent[] } };

describe("CrashReporter", () => {
  let locks: FakeLockManager;
  let uninstall: () => void;
  let store: PageSnapshotStore;
  let sent: Sent[];
  let status: number;

  const sendBatch = vi.fn(async (endpoint: string, request: BatchRequest) => {
    // Compression is on by default: gzip starts 1f 8b.
    const bytes = Buffer.from(request.body);
    const text = bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes).toString("utf8") : bytes.toString("utf8");
    sent.push({ endpoint, body: JSON.parse(text) });
    return { ok: status >= 200 && status < 300, status } as Response;
  });

  // By default this page loads in p1's tab, by a reload: p1 crashed.
  const SAME_TAB = { previousPageId: "p1", navigationType: "reload" };

  // Another page of the app, still running.
  const sibling = (startedAt: number) => {
    store.write(dead("live", { startedAt, lastSeenAt: NOW - 1_000 }));
    locks.holdElsewhere(pageLockName(APP, "live"));
  };

  type Tab = { previousPageId: string | null; navigationType: string | undefined };
  const OTHER_TAB: Tab = { previousPageId: null, navigationType: "navigate" };

  const reporter = (options: Record<string, unknown> = {}, apiKey = "key", tab: Tab = SAME_TAB) => {
    const config = new ConfigManager();
    config.initialize({
      appId: APP,
      apiKey,
      dsn: "https://collector.example.com",
      cluster: "c",
      options: { enabledEvents: ["crashes"], ...options },
    } as never);
    return new CrashReporter({ appId: APP, config, idGenerator: new RandomIdGenerator(), store, sendBatch, ...tab });
  };

  const run = async (crashReporter = reporter()) => {
    await crashReporter.run();
    await settleLocks();
    return crashReporter;
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    localStorage.clear();
    locks = new FakeLockManager();
    uninstall = installFakeLocks(locks);
    store = new PageSnapshotStore(APP);
    sent = [];
    status = 200;
    sendBatch.mockClear();
  });

  afterEach(() => {
    uninstall();
    vi.useRealTimers();
    delete (document as unknown as Record<string, unknown>).prerendering;
  });

  it("sends a page that died while visible as a PageCrash, under its own session, then deletes its snapshot", async () => {
    store.write(dead("p1"));
    await run();

    expect(sent).toHaveLength(1);
    const { endpoint, body } = sent[0]!;
    expect(endpoint).toBe("https://collector.example.com/json/rum");
    expect(body.sessionAttributes).toEqual(dead("p1").session);
    expect(body.events).toHaveLength(1);
    const [event] = body.events;
    expect(event).toMatchObject({
      type: "exception",
      timestamp: (NOW - 10_000) * 1e6,
      attributes: {
        error_type: PAGE_CRASH,
        error_message: "The page stopped while visible",
        error_fingerprint: "PageCrash",
        error_handled: false,
        error_stacktrace: [],
        location: VIEW,
        "error_metadata.fatal": true,
        "error_metadata.detector": "next-load",
        "error_metadata.proof": "same-tab",
        "error_metadata.crash_report_id": "p1",
      },
    });
    expect(store.read("p1")).toBeNull();
    expect(locks.isHeld(reportLockName(APP, "p1"))).toBe(false);
  });

  it("holds the report lock, never the dead page's own lock, while it sends", async () => {
    store.write(dead("p1"));
    sendBatch.mockImplementationOnce(() => new Promise<Response>(() => {}));
    void reporter().run();
    await vi.waitFor(() => expect(sendBatch).toHaveBeenCalledTimes(1));
    // A held page lock must always mean a running page: a sibling's proof rests on it.
    expect(locks.isHeld(pageLockName(APP, "p1"))).toBe(false);
    expect(locks.isHeld(reportLockName(APP, "p1"))).toBe(true);
  });

  it("sends a page that stopped while a sibling page kept running, from any tab", async () => {
    store.write(dead("p1"));
    sibling(NOW - 60_000);
    await run(reporter({}, "key", OTHER_TAB));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.events[0]!.attributes).toMatchObject({
      "error_metadata.proof": "sibling",
      "error_metadata.crash_report_id": "p1",
    });
    expect(store.read("p1")).toBeNull();
    expect(store.read("live")).not.toBeNull();
  });

  it("sends nothing from another tab when no sibling was running: the browser may have quit", async () => {
    store.write(dead("p1"));
    await run(reporter({}, "key", OTHER_TAB));
    expect(sent).toHaveLength(0);
    // Left for p1's own tab to settle.
    expect(store.read("p1")).not.toBeNull();
  });

  it("doesn't count a sibling that started after the page was last seen", async () => {
    store.write(dead("p1"));
    sibling(NOW - 5_000);
    await run(reporter({}, "key", OTHER_TAB));
    expect(sent).toHaveLength(0);
    expect(store.read("p1")).not.toBeNull();
  });

  it("doesn't count a sibling recorded without a start time, as an older SDK's page is", async () => {
    store.write(dead("p1"));
    store.write(dead("live", { lastSeenAt: NOW - 1_000 }));
    locks.holdElsewhere(pageLockName(APP, "live"));
    await run(reporter({}, "key", OTHER_TAB));
    expect(sent).toHaveLength(0);
    expect(store.read("p1")).not.toBeNull();
  });

  it("counts the sibling that has been open longest", async () => {
    store.write(dead("p1"));
    sibling(NOW - 5_000);
    store.write(dead("older", { startedAt: NOW - 60_000, lastSeenAt: NOW - 1_000 }));
    locks.holdElsewhere(pageLockName(APP, "older"));
    await run(reporter({}, "key", OTHER_TAB));
    expect(sent).toHaveLength(1);
  });

  it("doesn't count a sibling for a page last seen in the future: the clock went back", async () => {
    store.write(dead("p1", { lastSeenAt: NOW + 3_600_000 }));
    sibling(NOW - 60_000);
    await run(reporter({}, "key", OTHER_TAB));
    expect(sent).toHaveLength(0);
    expect(store.read("p1")).not.toBeNull();
  });

  it("deletes, without sending, a page whose tab reached the app by a navigation: it may be a restored tab's second page", async () => {
    store.write(dead("p1"));
    await run(reporter({}, "key", { previousPageId: "p1", navigationType: "navigate" }));
    expect(sent).toHaveLength(0);
    expect(store.read("p1")).toBeNull();
  });

  it("deletes, without sending, a page whose tab the browser restored", async () => {
    store.write(dead("p1"));
    await run(reporter({}, "key", { previousPageId: "p1", navigationType: "back_forward" }));
    expect(sent).toHaveLength(0);
    expect(store.read("p1")).toBeNull();
  });

  it("sends a page Safari reloaded after its crash, which arrives as back_forward, when a sibling kept running", async () => {
    store.write(dead("p1"));
    sibling(NOW - 60_000);
    await run(reporter({}, "key", { previousPageId: "p1", navigationType: "back_forward" }));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.events[0]!.attributes).toMatchObject({ "error_metadata.proof": "sibling" });
  });

  it("deletes, without sending, a page in this tab when how the page was reached is unknown", async () => {
    store.write(dead("p1"));
    await run(reporter({}, "key", { previousPageId: "p1", navigationType: undefined }));
    expect(sent).toHaveLength(0);
    expect(store.read("p1")).toBeNull();
  });

  it("leaves a page that still holds its lock, however old: another tab, or a hung page", async () => {
    store.write(dead("p1"));
    store.write(dead("p2", { lastSeenAt: NOW - MAX_SNAPSHOT_AGE_MS - 1 }));
    locks.holdElsewhere(pageLockName(APP, "p1"));
    locks.holdElsewhere(pageLockName(APP, "p2"));
    await settleLocks();
    await run();
    expect(sent).toHaveLength(0);
    expect(store.read("p1")).not.toBeNull();
    expect(store.read("p2")).not.toBeNull();
  });

  it("deletes, without sending, a page that died hidden", async () => {
    store.write(dead("p1", { visible: false }));
    await run();
    expect(sent).toHaveLength(0);
    expect(store.read("p1")).toBeNull();
  });

  it("deletes, without sending, a dead page's snapshot it can't read", async () => {
    localStorage.setItem(`gc_rum_page:${APP}:broken`, "{not json");
    await run();
    expect(sent).toHaveLength(0);
    expect(store.pageIds()).toEqual([]);
  });

  it("deletes, without sending, a snapshot older than 7 days", async () => {
    store.write(dead("p1", { lastSeenAt: NOW - MAX_SNAPSHOT_AGE_MS - 1 }));
    await run();
    expect(sent).toHaveLength(0);
    expect(store.read("p1")).toBeNull();
  });

  it("keeps a crash the collector refused, and sends it again, with the same id, on the next load", async () => {
    store.write(dead("p1"));
    status = 500;
    await run();
    expect(sent).toHaveLength(1);
    expect(store.read("p1")).toMatchObject({ proof: "same-tab" });

    // The next load is this tab's new page reloaded, or another tab: neither holds the proof.
    status = 200;
    await run(reporter({}, "key", { previousPageId: "p9", navigationType: "navigate" }));
    expect(sent).toHaveLength(2);
    expect(sent[1]!.body.events[0]!.attributes).toMatchObject({
      "error_metadata.crash_report_id": "p1",
      "error_metadata.proof": "same-tab",
    });
    expect(store.read("p1")).toBeNull();
  });

  it("sends a proven crash again from the dead page's own tab, restored since", async () => {
    store.write(dead("p1", { proof: "sibling" }));
    await run(reporter({}, "key", { previousPageId: "p1", navigationType: "back_forward" }));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.events[0]!.attributes).toMatchObject({ "error_metadata.proof": "sibling" });
    expect(store.read("p1")).toBeNull();
  });

  it("keeps a crash whose send failed on the network", async () => {
    store.write(dead("p1"));
    sendBatch.mockImplementationOnce(async () => {
      throw new TypeError("Failed to fetch");
    });
    await run();
    expect(store.read("p1")).not.toBeNull();
  });

  it("reports the other dead pages while one page's send never settles", async () => {
    store.write(dead("p1"));
    store.write(dead("p2"));
    sibling(NOW - 60_000);
    sendBatch.mockImplementationOnce(() => new Promise<Response>(() => {}));
    void reporter().run();
    await vi.waitFor(() => expect(sendBatch).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(store.pageIds()).toHaveLength(2));
  });

  it("sends a crash once when two pages load at the same moment", async () => {
    store.write(dead("p1"));
    await Promise.all([reporter().run(), reporter().run()]);
    await settleLocks();
    expect(sent).toHaveLength(1);
  });

  it("lets beforeSend drop it, and doesn't try again", async () => {
    store.write(dead("p1"));
    await run(reporter({ beforeSend: () => false }));
    expect(sent).toHaveLength(0);
    expect(store.pageIds()).toEqual([]);
  });

  it("keeps the snapshot when there's no API key to send with", async () => {
    store.write(dead("p1"));
    await run(reporter({}, ""));
    expect(sent).toHaveLength(0);
    expect(store.read("p1")).not.toBeNull();
  });

  it("leaves it out when options.errors.ignore matches", async () => {
    store.write(dead("p1"));
    await run(reporter({ errors: { ignore: ["PageCrash"] } }));
    expect(sent).toHaveLength(0);
    expect(store.read("p1")).toBeNull();
  });

  it("applies enrichEvent", async () => {
    store.write(dead("p1"));
    await run(
      reporter({
        enrichEvent: (event: { attributes: Record<string, unknown> }) => ({
          ...event,
          attributes: { ...event.attributes, team: "payments" },
        }),
      })
    );
    expect(sent[0]!.body.events[0]!.attributes).toMatchObject({ team: "payments", error_type: PAGE_CRASH });
  });

  it("sends nothing after stop()", async () => {
    store.write(dead("p1"));
    const crashReporter = reporter();
    crashReporter.stop();
    await run(crashReporter);
    expect(sent).toHaveLength(0);
  });

  it("sends nothing when stopped while the browser is listing its locks", async () => {
    store.write(dead("p1"));
    const answer = locks.holdQuery();
    const crashReporter = reporter();
    const scan = crashReporter.run();
    crashReporter.stop();
    answer();
    await scan;
    await settleLocks();
    expect(sent).toHaveLength(0);
    expect(store.read("p1")).not.toBeNull();
  });

  it("deletes only snapshots over 7 days old when the browser can't list its locks", async () => {
    store.write(dead("p1"));
    store.write(dead("hidden", { visible: false }));
    store.write(dead("old", { lastSeenAt: NOW - MAX_SNAPSHOT_AGE_MS - 1 }));
    locks.queryError = new Error("not supported");
    await run();
    expect(sent).toHaveLength(0);
    expect(store.pageIds().sort()).toEqual(["hidden", "p1"]);

    locks.queryError = null;
    (locks as unknown as { query?: unknown }).query = undefined;
    store.write(dead("old", { lastSeenAt: NOW - MAX_SNAPSHOT_AGE_MS - 1 }));
    await run();
    expect(store.pageIds().sort()).toEqual(["hidden", "p1"]);
  });

  it("scans after the current task, not inside init()", async () => {
    store.write(dead("p1"));
    const crashReporter = reporter();
    crashReporter.start();
    await settleLocks(20);
    expect(sent).toHaveLength(0);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    crashReporter.stop();
  });

  it("scans nothing when stopped before the scan starts", async () => {
    store.write(dead("p1"));
    const crashReporter = reporter();
    crashReporter.start();
    crashReporter.stop();
    await drainAsyncSends();
    await settleLocks(20);
    expect(sent).toHaveLength(0);
    expect(store.read("p1")).not.toBeNull();
  });

  it("waits for a prerendered page to be shown", async () => {
    store.write(dead("p1"));
    Object.defineProperty(document, "prerendering", { value: true, configurable: true });
    reporter().start();
    await drainAsyncSends();
    await settleLocks();
    expect(sent).toHaveLength(0);

    Object.defineProperty(document, "prerendering", { value: false, configurable: true });
    document.dispatchEvent(new Event("prerenderingchange"));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
  });

  it("leaves other apps' snapshots alone", async () => {
    new PageSnapshotStore("app-b").write(dead("other"));
    await run();
    expect(sent).toHaveLength(0);
    expect(new PageSnapshotStore("app-b").read("other")).not.toBeNull();
  });
});
