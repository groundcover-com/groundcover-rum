import { beforeEach, describe, expect, it } from "vitest";
import { envelopeForSnapshot, PageSnapshotStore, type PageSnapshot } from "./page-snapshot-store";

const snapshot = (pageId: string, overrides: Partial<PageSnapshot> = {}): PageSnapshot => ({
  v: 1,
  pageId,
  session: { session_id: "session-a", session_start_time: 1 },
  startedAt: 1_000,
  lastSeenAt: 2_000,
  visible: true,
  ...overrides,
});

describe("PageSnapshotStore", () => {
  beforeEach(() => localStorage.clear());

  it("writes, reads and removes a page's snapshot under its app", () => {
    const store = new PageSnapshotStore("app-a");
    store.write(snapshot("p1"));
    expect(localStorage.getItem("gc_rum_page:app-a:p1")).not.toBeNull();
    expect(store.read("p1")).toEqual(snapshot("p1"));
    store.remove("p1");
    expect(store.read("p1")).toBeNull();
  });

  it("lists only its own app's snapshots", () => {
    new PageSnapshotStore("app-b").write(snapshot("other"));
    const store = new PageSnapshotStore("app-a");
    store.write(snapshot("p1"));
    store.write(snapshot("p2"));
    expect(store.list().map((item) => item.pageId).sort()).toEqual(["p1", "p2"]);
  });

  it("deletes a snapshot it can't read when it lists", () => {
    localStorage.setItem("gc_rum_page:app-a:broken", "{not json");
    localStorage.setItem("gc_rum_page:app-a:old", JSON.stringify({ ...snapshot("old"), v: 0 }));
    localStorage.setItem("gc_rum_page:app-a:moved", JSON.stringify(snapshot("elsewhere")));
    const store = new PageSnapshotStore("app-a");
    expect(store.list()).toEqual([]);
    expect(localStorage.length).toBe(0);
  });

  it("removes all of its app's snapshots, and only those", () => {
    new PageSnapshotStore("app-b").write(snapshot("other"));
    const store = new PageSnapshotStore("app-a");
    store.write(snapshot("p1"));
    store.write(snapshot("p2"));
    store.removeAll();
    expect(store.list()).toEqual([]);
    expect(new PageSnapshotStore("app-b").list()).toHaveLength(1);
  });

  it("leaves a snapshot in a newer format to the SDK that wrote it", () => {
    const newer = JSON.stringify({ ...snapshot("p2"), v: 2 });
    localStorage.setItem("gc_rum_page:app-a:p2", newer);
    const store = new PageSnapshotStore("app-a");
    store.write(snapshot("p1"));
    expect(store.list().map((item) => item.pageId)).toEqual(["p1"]);
    expect(store.read("p2")).toBeNull();
    expect(localStorage.getItem("gc_rum_page:app-a:p2")).toBe(newer);
  });

  it("goes on when it can't write", () => {
    const full = {
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    } as unknown as Storage;
    expect(() => new PageSnapshotStore("app-a", full).write(snapshot("p1"))).not.toThrow();
    expect(() => new PageSnapshotStore("app-a", null).write(snapshot("p1"))).not.toThrow();
  });
});

describe("envelopeForSnapshot", () => {
  it("keeps only the user's id", () => {
    const envelope = envelopeForSnapshot({
      session_id: "s",
      session_start_time: 1,
      user: { id: "u-1", email: "someone@example.com", name: "Someone" },
      browser: { name: "Chrome" },
    });
    expect(envelope).toEqual({ session_id: "s", session_start_time: 1, user: { id: "u-1" }, browser: { name: "Chrome" } });
  });

  it("leaves an empty user when there's no id", () => {
    expect(envelopeForSnapshot({ session_id: "s", session_start_time: 1, user: { email: "a@b.c" } }).user).toEqual({});
    expect(envelopeForSnapshot({ session_id: "s", session_start_time: 1 }).user).toEqual({});
  });
});
