import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigManager } from "@groundcover/rum-core/config/config-manager";
import { RandomIdGenerator } from "@groundcover/rum-core/common/id-generator";
import type { BatchRequest } from "@groundcover/rum-core/transporter/transporter";
import { FakeLockManager, installFakeLocks, settleLocks } from "../test-utils/fake-locks";
import { CrashReporter, PAGE_CRASH } from "./crash-reporter";
import { MAX_SNAPSHOT_AGE_MS, PageSnapshotStore, type PageSnapshot } from "./page-snapshot-store";
import { pageLockName, tabPageKey } from "./page-liveness";

const APP = "app-a";
const NOW = 1_700_000_000_000;
const VIEW = { path: "/checkout", url: "https://app.example.com/checkout", title: "Checkout" };

const dead = (pageId: string, overrides: Partial<PageSnapshot> = {}): PageSnapshot => ({
  v: 1,
  pageId,
  session: { session_id: "dead-session", session_start_time: 5, user: { id: "u-1" }, "service.name": APP },
  view: VIEW,
  lastAction: { type: "click", target: "button#pay" },
  startedAt: NOW - 60_000,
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

  const reporter = (options: Record<string, unknown> = {}, pageId = "this-page") => {
    const config = new ConfigManager();
    config.initialize({
      appId: APP,
      apiKey: "key",
      dsn: "https://collector.example.com",
      cluster: "c",
      options: { enabledEvents: ["crashes"], ...options },
    } as never);
    return new CrashReporter({ appId: APP, pageId, config, idGenerator: new RandomIdGenerator(), store, sendBatch });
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
    sessionStorage.clear();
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
        "error_metadata.found_by": "later-visit",
        "error_metadata.crash_report_id": "p1",
        "error_metadata.page_started_at": NOW - 60_000,
        "error_metadata.last_seen_at": NOW - 10_000,
        "error_metadata.last_action.type": "click",
        "error_metadata.last_action.target": "button#pay",
      },
    });
    expect(store.read("p1")).toBeNull();
    expect(locks.isHeld(pageLockName(APP, "p1"))).toBe(false);
  });

  it("says it was found in the same tab when it was this tab's previous page", async () => {
    store.write(dead("p1"));
    sessionStorage.setItem(tabPageKey(APP), "p1");
    await run();
    expect(sent[0]!.body.events[0]!.attributes["error_metadata.found_by"]).toBe("same-tab");
  });

  it("leaves a page that still holds its lock: another tab, or a hung page", async () => {
    store.write(dead("p1"));
    locks.holdElsewhere(pageLockName(APP, "p1"));
    await settleLocks();
    await run();
    expect(sent).toHaveLength(0);
    expect(store.read("p1")).not.toBeNull();
  });

  it("deletes, without sending, a page that died hidden", async () => {
    store.write(dead("p1", { visible: false }));
    await run();
    expect(sent).toHaveLength(0);
    expect(store.read("p1")).toBeNull();
  });

  it("deletes, without sending, a snapshot older than 7 days", async () => {
    store.write(dead("p1", { lastSeenAt: NOW - MAX_SNAPSHOT_AGE_MS - 1 }));
    await run();
    expect(sent).toHaveLength(0);
    expect(store.read("p1")).toBeNull();
  });

  it("never reports its own page", async () => {
    store.write(dead("this-page"));
    await run();
    expect(sent).toHaveLength(0);
    expect(store.read("this-page")).not.toBeNull();
  });

  it("keeps a crash the collector refused, and sends it again, with the same id, on the next load", async () => {
    store.write(dead("p1"));
    status = 500;
    await run();
    expect(sent).toHaveLength(1);
    expect(store.read("p1")).not.toBeNull();

    status = 200;
    await run();
    expect(sent).toHaveLength(2);
    expect(sent[1]!.body.events[0]!.attributes["error_metadata.crash_report_id"]).toBe("p1");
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

  it("sends a crash once when two pages load at the same moment", async () => {
    store.write(dead("p1"));
    await Promise.all([reporter({}, "tab-a").run(), reporter({}, "tab-b").run()]);
    await settleLocks();
    expect(sent).toHaveLength(1);
  });

  it("lets beforeSend drop it, and doesn't try again", async () => {
    store.write(dead("p1"));
    store.write(dead("p2"));
    let calls = 0;
    await run(
      reporter({
        beforeSend: (event: { attributes: Record<string, unknown> }) => {
          calls += 1;
          if (event.attributes["error_metadata.crash_report_id"] === "p2") throw new Error("broken hook");
          return false;
        },
      })
    );
    expect(calls).toBe(2);
    expect(sent).toHaveLength(0);
    expect(store.list()).toEqual([]);
  });

  it("sends it when beforeSend returns nothing, as React Native does", async () => {
    store.write(dead("p1"));
    await run(reporter({ beforeSend: () => undefined }));
    expect(sent).toHaveLength(1);
  });

  it("keeps the snapshot, without waiting, when there's no API key to send with", async () => {
    store.write(dead("p1"));
    const config = new ConfigManager();
    config.initialize({ appId: APP, apiKey: "", dsn: "https://collector.example.com", cluster: "c" } as never);
    const keyless = new CrashReporter({
      appId: APP,
      pageId: "this-page",
      config,
      idGenerator: new RandomIdGenerator(),
      store,
      sendBatch,
    });
    const started = performance.now();
    await run(keyless);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(sent).toHaveLength(0);
    expect(store.read("p1")).not.toBeNull();
  });

  it("leaves it out when options.errors.ignore matches", async () => {
    store.write(dead("p1"));
    await run(reporter({ errors: { ignore: ["PageCrash"] } }));
    expect(sent).toHaveLength(0);
    expect(store.read("p1")).toBeNull();
  });

  it("applies enrichEvent, and sends the event as built when the hook breaks", async () => {
    store.write(dead("p1"));
    store.write(dead("p2"));
    await run(
      reporter({
        enrichEvent: (event: { attributes: Record<string, unknown> }) => {
          if (event.attributes["error_metadata.crash_report_id"] === "p2") return {};
          return { ...event, attributes: { ...event.attributes, team: "payments" } };
        },
      })
    );
    const byId = Object.fromEntries(
      sent.map(({ body }) => [body.events[0]!.attributes["error_metadata.crash_report_id"], body.events[0]!.attributes])
    );
    expect(byId.p1).toMatchObject({ team: "payments", error_type: PAGE_CRASH });
    expect(byId.p2).toMatchObject({ error_type: PAGE_CRASH });
    expect(byId.p2).not.toHaveProperty("team");
  });

  it("sends nothing after stop()", async () => {
    store.write(dead("p1"));
    const crashReporter = reporter();
    crashReporter.stop();
    await run(crashReporter);
    expect(sent).toHaveLength(0);
  });

  it("scans once the page is idle, not inside init()", async () => {
    store.write(dead("p1"));
    const crashReporter = reporter();
    crashReporter.start();
    await settleLocks(20);
    expect(sent).toHaveLength(0);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    crashReporter.stop();
  });

  it("scans nothing when stopped before the page is idle", async () => {
    store.write(dead("p1"));
    const crashReporter = reporter();
    crashReporter.start();
    crashReporter.stop();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await settleLocks(20);
    expect(sent).toHaveLength(0);
    expect(store.read("p1")).not.toBeNull();
  });

  it("waits for a prerendered page to be shown", async () => {
    store.write(dead("p1"));
    Object.defineProperty(document, "prerendering", { value: true, configurable: true });
    reporter().start();
    await new Promise((resolve) => setTimeout(resolve, 20));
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
