import { beforeEach, describe, expect, it } from "vitest";
import { envelopeForSnapshot, PageSnapshotStore, type PageSnapshot } from "./page-snapshot-store";

const snapshot = (pageId: string, overrides: Partial<PageSnapshot> = {}): PageSnapshot => ({
  pageId,
  session: { session_id: "session-a", session_start_time: 1 },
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

  it("lists only its own app's page ids", () => {
    new PageSnapshotStore("app-b").write(snapshot("other"));
    const store = new PageSnapshotStore("app-a");
    store.write(snapshot("p1"));
    store.write(snapshot("p2"));
    expect(store.pageIds().sort()).toEqual(["p1", "p2"]);
  });

  it("reads nothing from a snapshot it can't read", () => {
    localStorage.setItem("gc_rum_page:app-a:broken", "{not json");
    localStorage.setItem("gc_rum_page:app-a:moved", JSON.stringify(snapshot("elsewhere")));
    const store = new PageSnapshotStore("app-a");
    expect(store.read("broken")).toBeNull();
    expect(store.read("moved")).toBeNull();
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
