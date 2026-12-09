import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markTabPage, navigationType, takeTabPageId } from "./page-liveness";

const APP = "app-a";

describe("the tab's page id", () => {
  beforeEach(() => sessionStorage.clear());
  afterEach(() => vi.unstubAllGlobals());

  it("is taken once: a page that doesn't record leaves none for the next page of the tab", () => {
    markTabPage(APP, "page-1");
    expect(takeTabPageId(APP)).toBe("page-1");
    expect(takeTabPageId(APP)).toBeNull();
  });

  it("is kept per app", () => {
    markTabPage(APP, "page-1");
    expect(takeTabPageId("app-b")).toBeNull();
    expect(takeTabPageId(APP)).toBe("page-1");
  });

  it("is null, and noting it does nothing, when sessionStorage is blocked", () => {
    const blocked = () => {
      throw new DOMException("blocked", "SecurityError");
    };
    vi.stubGlobal("sessionStorage", { getItem: blocked, setItem: blocked, removeItem: blocked });
    expect(() => markTabPage(APP, "page-1")).not.toThrow();
    expect(takeTabPageId(APP)).toBeNull();
  });
});

describe("navigationType", () => {
  afterEach(() => vi.restoreAllMocks());

  it("is the navigation entry's type", () => {
    vi.spyOn(performance, "getEntriesByType").mockReturnValue([{ type: "reload" } as unknown as PerformanceEntry]);
    expect(navigationType()).toBe("reload");
  });

  it("is undefined when the browser has no navigation entry, or reading it throws", () => {
    vi.spyOn(performance, "getEntriesByType").mockReturnValue([]);
    expect(navigationType()).toBeUndefined();
    vi.spyOn(performance, "getEntriesByType").mockImplementation(() => {
      throw new Error("no");
    });
    expect(navigationType()).toBeUndefined();
  });
});
