import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BaseEvent } from "@groundcover/rum-core/events/types";
import { FakeLockManager, installFakeLocks, settleLocks } from "../test-utils/fake-locks";
import { PageLifeRecorder, SNAPSHOT_INTERVAL_MS } from "./page-life-recorder";
import { PageSnapshotStore } from "./page-snapshot-store";
import { pageLockName, tabPageKey } from "./page-liveness";

const APP = "app-a";
const PAGE = "page-1";
const LOCK = pageLockName(APP, PAGE);
const VIEW = { path: "/orders/#", url: "https://app.example.com/orders/1234", title: "Orders" };

const click = (selector: string): BaseEvent =>
  ({ type: "dom.event", attributes: { dom_event_type: "click", dom_event_selector: selector } }) as unknown as BaseEvent;

function setVisibility(state: "visible" | "hidden"): void {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("PageLifeRecorder", () => {
  let locks: FakeLockManager;
  let uninstall: () => void;
  let store: PageSnapshotStore;
  let recorder: PageLifeRecorder;
  let user: Record<string, unknown>;
  // The events the SDK accepted, as the pool hands them to its observers.
  let observers: Set<(event: BaseEvent) => void>;
  const accept = (event: BaseEvent) => observers.forEach((listener) => listener(event));

  const start = () => {
    recorder = new PageLifeRecorder({
      appId: APP,
      pageId: PAGE,
      store,
      envelope: () => ({ session_id: "session-a", session_start_time: 1, user }),
      view: () => VIEW,
      observe: (listener) => {
        observers.add(listener);
        return () => observers.delete(listener);
      },
    });
    recorder.start();
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(1_700_000_000_000);
    localStorage.clear();
    sessionStorage.clear();
    locks = new FakeLockManager();
    uninstall = installFakeLocks(locks);
    store = new PageSnapshotStore(APP);
    user = { id: "u-1", email: "someone@example.com" };
    observers = new Set();
  });

  afterEach(() => {
    recorder?.stop();
    uninstall();
    vi.useRealTimers();
    delete (document as unknown as Record<string, unknown>).visibilityState;
    delete (document as unknown as Record<string, unknown>).prerendering;
  });

  it("takes its lock, then writes a snapshot with the user's id only", async () => {
    start();
    expect(store.read(PAGE)).toBeNull();
    await settleLocks();

    expect(locks.isHeld(LOCK)).toBe(true);
    expect(store.read(PAGE)).toEqual({
      v: 1,
      pageId: PAGE,
      session: { session_id: "session-a", session_start_time: 1, user: { id: "u-1" } },
      view: VIEW,
      startedAt: 1_700_000_000_000,
      lastSeenAt: 1_700_000_000_000,
      visible: true,
    });
    // The tab's latest page, for the next load in this tab.
    expect(sessionStorage.getItem(tabPageKey(APP))).toBe(PAGE);
  });

  it("records the last action, no more than once per 5 s", async () => {
    start();
    await settleLocks();

    vi.advanceTimersByTime(1_000);
    accept(click("button#pay"));
    await settleLocks();
    expect(store.read(PAGE)!.lastAction).toBeUndefined();

    // 5 s after the first write.
    vi.advanceTimersByTime(SNAPSHOT_INTERVAL_MS - 1_000);
    await settleLocks();
    expect(store.read(PAGE)).toMatchObject({
      lastAction: { type: "click", target: "button#pay" },
      lastSeenAt: 1_700_000_005_000,
    });
  });

  it("records a route change", async () => {
    start();
    await settleLocks();
    vi.advanceTimersByTime(SNAPSHOT_INTERVAL_MS);
    const location = { path: "/orders/#", url: "https://app.example.com/orders/99", title: "Order" };
    accept({ type: "navigation", attributes: { location } } as unknown as BaseEvent);
    // Not inside the task that sent it.
    expect(store.read(PAGE)!.lastSeenAt).toBe(1_700_000_000_000);
    vi.advanceTimersByTime(0);
    await settleLocks();
    expect(store.read(PAGE)).toMatchObject({ lastSeenAt: 1_700_000_005_000, view: location });
  });

  it("records a visibility change at once", async () => {
    start();
    await settleLocks();
    setVisibility("hidden");
    await settleLocks();
    expect(store.read(PAGE)!.visible).toBe(false);
    setVisibility("visible");
    await settleLocks();
    expect(store.read(PAGE)!.visible).toBe(true);
  });

  it("deletes its snapshot and lets the lock go on beforeunload, and records again on the next action", async () => {
    start();
    await settleLocks();

    window.dispatchEvent(new Event("beforeunload"));
    expect(store.read(PAGE)).toBeNull();
    await settleLocks();
    expect(locks.isHeld(LOCK)).toBe(false);

    // Leaving still: nothing is written.
    setVisibility("hidden");
    await settleLocks();
    expect(store.read(PAGE)).toBeNull();

    // The leave was cancelled and the user goes on.
    setVisibility("visible");
    vi.advanceTimersByTime(SNAPSHOT_INTERVAL_MS);
    accept(click("button#stay"));
    vi.advanceTimersByTime(0);
    await settleLocks();
    expect(locks.isHeld(LOCK)).toBe(true);
    expect(store.read(PAGE)!.lastAction).toEqual({ type: "click", target: "button#stay" });
  });

  it("deletes its snapshot on pagehide, and records again when the page is restored", async () => {
    start();
    await settleLocks();

    window.dispatchEvent(new Event("pagehide"));
    expect(store.read(PAGE)).toBeNull();
    recorder.noteEvent(click("button#late"));
    vi.advanceTimersByTime(SNAPSHOT_INTERVAL_MS);
    await settleLocks();
    expect(store.read(PAGE)).toBeNull();
    expect(locks.isHeld(LOCK)).toBe(false);

    // Another page loaded in this tab meanwhile, and recorded itself as the tab's latest.
    sessionStorage.setItem(tabPageKey(APP), "page-2");
    const restored = new Event("pageshow") as PageTransitionEvent;
    Object.defineProperty(restored, "persisted", { value: true });
    window.dispatchEvent(restored);
    await settleLocks();
    expect(locks.isHeld(LOCK)).toBe(true);
    expect(store.read(PAGE)).not.toBeNull();
    // This page is the tab's latest again: a crash now is found by the tab's next load.
    expect(sessionStorage.getItem(tabPageKey(APP))).toBe(PAGE);
  });

  it("leaves no snapshot and no lock on stop()", async () => {
    start();
    await settleLocks();
    recorder.stop();
    await settleLocks();
    expect(store.read(PAGE)).toBeNull();
    expect(locks.isHeld(LOCK)).toBe(false);

    recorder.noteEvent(click("button#after"));
    setVisibility("hidden");
    vi.advanceTimersByTime(SNAPSHOT_INTERVAL_MS);
    await settleLocks();
    expect(store.read(PAGE)).toBeNull();
  });

  it("writes nothing if it's stopped while the lock is being granted", async () => {
    start();
    recorder.stop();
    await settleLocks();
    expect(store.read(PAGE)).toBeNull();
    expect(locks.isHeld(LOCK)).toBe(false);
  });

  it("waits for a prerendered page to be shown", async () => {
    Object.defineProperty(document, "prerendering", { value: true, configurable: true });
    start();
    await settleLocks();
    expect(store.read(PAGE)).toBeNull();
    expect(sessionStorage.getItem(tabPageKey(APP))).toBeNull();

    Object.defineProperty(document, "prerendering", { value: false, configurable: true });
    document.dispatchEvent(new Event("prerenderingchange"));
    await settleLocks();
    expect(store.read(PAGE)).not.toBeNull();
  });

  it("records the envelope again when it changes", async () => {
    start();
    await settleLocks();
    user = {};
    vi.advanceTimersByTime(SNAPSHOT_INTERVAL_MS);
    recorder.touch();
    vi.advanceTimersByTime(0);
    await settleLocks();
    expect(store.read(PAGE)!.session.user).toEqual({});
  });

  it("on forgetUser(), deletes every page's snapshot and records this one again", async () => {
    start();
    await settleLocks();
    store.write({ ...store.read(PAGE)!, pageId: "dead-page" });
    user = {};
    recorder.forgetUser();
    await settleLocks();
    expect(store.list().map((item) => item.pageId)).toEqual([PAGE]);
    expect(store.read(PAGE)!.session.user).toEqual({});
  });

  it("stops hearing the SDK's events on stop()", async () => {
    start();
    expect(observers.size).toBe(1);
    recorder.stop();
    expect(observers.size).toBe(0);
  });
});
