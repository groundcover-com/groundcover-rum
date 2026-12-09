import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "@/session-manager/session-manager";
import { InstrumentationManager } from "@/events/instrumentation-manager";
import type { SDKConfigInput } from "@/config/types";
import { BASE_CONFIG, drainAsyncSends } from "@/test-utils/pipeline";
import { FakeLockManager, installFakeLocks, settleLocks } from "../test-utils/fake-locks";
import { PageSnapshotStore, type PageSnapshot } from "./page-snapshot-store";
import { pageLockName } from "./page-liveness";

// The crash pieces as the SDK wires them: recorded by a sampled page, reported
// by the next one whether or not it's sampled, and cleaned up by destroy().
const APP = BASE_CONFIG.appId;

const config = (options: Record<string, unknown> = {}): SDKConfigInput => ({
  ...BASE_CONFIG,
  options: { ...BASE_CONFIG.options, enabledEvents: [], ...options } as SDKConfigInput["options"],
});

const deadPage = (pageId: string): PageSnapshot => ({
  pageId,
  session: { session_id: "dead-session", session_start_time: 7, user: { id: "user-1" } },
  view: { path: "/checkout", url: "https://app.example.com/checkout", title: "Checkout" },
  lastSeenAt: Date.now() - 5_000,
  visible: true,
});

describe("crash detection, wired into the SDK", () => {
  let locks: FakeLockManager;
  let uninstall: () => void;
  let fetchMock: ReturnType<typeof vi.fn>;
  let manager: SessionManager | null = null;
  const store = () => new PageSnapshotStore(APP);
  const ownSnapshots = () =>
    store()
      .pageIds()
      .filter((pageId) => pageId !== "dead" && pageId !== "sibling")
      .map((pageId) => store().read(pageId));

  const sentEvents = () =>
    fetchMock.mock.calls.map(([, init]) => JSON.parse(new TextDecoder().decode(Buffer.from((init as { body: Uint8Array }).body))));

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    locks = new FakeLockManager();
    uninstall = installFakeLocks(locks);
    vi.stubGlobal("Worker", undefined);
    fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    manager?.destroy();
    manager = null;
    vi.useRealTimers();
    uninstall();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("records a sampled page, with the user's id only, and leaves nothing after destroy()", async () => {
    manager = new SessionManager(config({ sessionSampleRate: 1 }));
    await settleLocks();

    const [own, ...rest] = ownSnapshots();
    expect(rest).toHaveLength(0);
    expect(own!.session).toMatchObject({ session_id: manager.getSessionId(), user: { id: "user-1" } });
    expect(JSON.stringify(own)).not.toContain("user@example.com");
    expect(locks.isHeld(pageLockName(APP, own!.pageId))).toBe(true);

    manager.destroy();
    manager = null;
    await settleLocks();
    expect(ownSnapshots()).toHaveLength(0);
    expect(locks.isHeld(pageLockName(APP, own!.pageId))).toBe(false);
  });

  it("records the page's new route after a pushState", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    manager = new SessionManager(config({ sessionSampleRate: 1, enabledEvents: ["crashes", "navigation"] }));
    await settleLocks();
    history.pushState({}, "", "/after-click");
    await vi.advanceTimersByTimeAsync(5_000);
    await settleLocks();
    expect(ownSnapshots()[0]!.view!.path).toBe("/after-click");
    history.replaceState({}, "", "/");
  });

  it("reports a page that died on the next load, under the dead page's session, even when this one isn't sampled", async () => {
    store().write(deadPage("dead"));
    // A page that was already open, and still is: the browser kept running.
    store().write({ ...deadPage("sibling"), startedAt: Date.now() - 60_000 });
    locks.holdElsewhere(pageLockName(APP, "sibling"));
    vi.spyOn(Math, "random").mockReturnValue(0.99);
    manager = new SessionManager(config({ sessionSampleRate: 0.5 }));
    await settleLocks(20);
    await drainAsyncSends();

    const batches = sentEvents();
    expect(batches).toHaveLength(1);
    expect(batches[0].sessionAttributes).toEqual(deadPage("dead").session);
    expect(batches[0].events[0].attributes).toMatchObject({
      error_type: "PageCrash",
      "error_metadata.crash_report_id": "dead",
      location: deadPage("dead").view,
    });
    expect(store().read("dead")).toBeNull();
    // Not sampled: this page records nothing.
    expect(ownSnapshots()).toHaveLength(0);
  });

  it("reports a page that crashed in this tab when the tab is reloaded, though this page then notes its own id there", async () => {
    store().write(deadPage("dead"));
    sessionStorage.setItem(`gc_rum_tab_page:${APP}`, "dead");
    vi.spyOn(performance, "getEntriesByType").mockReturnValue([{ type: "reload" } as unknown as PerformanceEntry]);
    manager = new SessionManager(config({ sessionSampleRate: 1 }));
    await settleLocks(20);
    await drainAsyncSends();

    const crashes = sentEvents().flatMap((batch) => batch.events).filter((event) => event.attributes?.error_type === "PageCrash");
    expect(crashes).toHaveLength(1);
    expect(crashes[0].attributes).toMatchObject({ "error_metadata.proof": "same-tab", "error_metadata.crash_report_id": "dead" });
    expect(sessionStorage.getItem(`gc_rum_tab_page:${APP}`)).toBe(ownSnapshots()[0]!.pageId);
  });

  it("reports nothing for a dead page found from a new tab with no other page open: the browser may have quit", async () => {
    store().write(deadPage("dead"));
    manager = new SessionManager(config({ sessionSampleRate: 1 }));
    await settleLocks(20);
    await drainAsyncSends();
    const crashes = sentEvents().flatMap((batch) => batch.events).filter((event) => event.attributes?.error_type === "PageCrash");
    expect(crashes).toHaveLength(0);
  });

  it("reports nothing, and keeps the dead page's snapshot for the next load, when init fails", async () => {
    store().write(deadPage("dead"));
    vi.spyOn(InstrumentationManager.prototype, "instrument").mockImplementation(() => {
      throw new Error("startup broke");
    });
    expect(() => new SessionManager(config({ sessionSampleRate: 1 }))).toThrow("startup broke");
    await drainAsyncSends();
    await settleLocks(20);
    await drainAsyncSends();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(store().pageIds()).toEqual(["dead"]);
  });

  it("records and reports nothing when enabledEvents leaves crashes out", async () => {
    store().write(deadPage("dead"));
    manager = new SessionManager(config({ sessionSampleRate: 1, enabledEvents: ["exceptions"] }));
    await settleLocks(20);
    await drainAsyncSends();
    const crashes = sentEvents().flatMap((batch) => batch.events).filter((event) => event.attributes?.error_type === "PageCrash");
    expect(crashes).toHaveLength(0);
    expect(store().pageIds()).toEqual(["dead"]);
  });
});
