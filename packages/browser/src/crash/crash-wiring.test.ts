import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "@/session-manager/session-manager";
import { InstrumentationManager } from "@/events/instrumentation-manager";
import type { SDKConfigInput } from "@/config/types";
import { BASE_CONFIG, drainAsyncSends } from "@/test-utils/pipeline";
import { FakeLockManager, installFakeLocks, settleLocks } from "../test-utils/fake-locks";
import { PageSnapshotStore, type PageSnapshot } from "./page-snapshot-store";
import { pageLockName } from "./page-liveness";

// The crash pieces as the SDK wires them: recorded by a sampled page, reported
// by the next one whether or not it's sampled, and cleaned up by destroy() and
// by clearing the user.
const APP = BASE_CONFIG.appId;

const config = (options: Record<string, unknown> = {}): SDKConfigInput => ({
  ...BASE_CONFIG,
  options: { ...BASE_CONFIG.options, enabledEvents: [], ...options } as SDKConfigInput["options"],
});

const deadPage = (pageId: string): PageSnapshot => ({
  v: 1,
  pageId,
  session: { session_id: "dead-session", session_start_time: 7, user: { id: "user-1" } },
  view: { path: "/checkout", url: "https://app.example.com/checkout", title: "Checkout" },
  startedAt: Date.now() - 60_000,
  lastSeenAt: Date.now() - 5_000,
  visible: true,
});

describe("crash detection, wired into the SDK", () => {
  let locks: FakeLockManager;
  let uninstall: () => void;
  let fetchMock: ReturnType<typeof vi.fn>;
  let manager: SessionManager | null = null;
  const store = () => new PageSnapshotStore(APP);
  const ownSnapshots = () => store().list().filter((snapshot) => snapshot.pageId !== "dead");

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

  it("deletes every snapshot of the app when the user is cleared", async () => {
    manager = new SessionManager(config({ sessionSampleRate: 1 }));
    await settleLocks();
    // A crash not yet reported: a page that's still held, so this load left it.
    store().write(deadPage("dead"));
    locks.holdElsewhere(pageLockName(APP, "dead"));

    manager.updateConfig({ user: null });
    await settleLocks();
    expect(store().read("dead")).toBeNull();
    // This page records again at once, without a user.
    const [own] = ownSnapshots();
    expect(own!.session.user).toEqual({});
  });

  it("reports a page that died on the next load, under the dead page's session, even when this one isn't sampled", async () => {
    store().write(deadPage("dead"));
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

  it("reports nothing, and keeps the dead page's snapshot for the next load, when init fails", async () => {
    store().write(deadPage("dead"));
    vi.spyOn(InstrumentationManager.prototype, "instrument").mockImplementation(() => {
      throw new Error("startup broke");
    });
    expect(() => new SessionManager(config({ sessionSampleRate: 1 }))).toThrow("startup broke");
    await new Promise((resolve) => setTimeout(resolve, 20));
    await settleLocks(20);
    await drainAsyncSends();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(store().list().map((snapshot) => snapshot.pageId)).toEqual(["dead"]);
  });

  it("deletes snapshots unsent when sessionSampleRate is 0", async () => {
    store().write(deadPage("dead"));
    manager = new SessionManager(config({ sessionSampleRate: 0 }));
    await settleLocks(20);
    await drainAsyncSends();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(store().list()).toHaveLength(0);
  });

  it("records and reports nothing when enabledEvents leaves crashes out", async () => {
    store().write(deadPage("dead"));
    manager = new SessionManager(config({ sessionSampleRate: 1, enabledEvents: ["exceptions"] }));
    await settleLocks(20);
    await drainAsyncSends();
    const crashes = sentEvents().flatMap((batch) => batch.events).filter((event) => event.attributes?.error_type === "PageCrash");
    expect(crashes).toHaveLength(0);
    expect(store().list().map((snapshot) => snapshot.pageId)).toEqual(["dead"]);
  });
});
