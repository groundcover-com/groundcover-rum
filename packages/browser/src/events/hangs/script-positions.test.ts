import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POSITION_WAIT_MS, positionAt, positionFromEntry, ScriptPositions } from "./script-positions";

// The page's fetch, as the module takes it when it loads.
const fetchStub = vi.hoisted(() => {
  const stub = vi.fn();
  globalThis.fetch = stub as unknown as typeof fetch;
  return stub;
});

describe("positionAt", () => {
  it("counts lines and columns from 1, with lines ending at \\n", () => {
    const text = "abc\ndef\nghi";
    expect(positionAt(text, 0)).toEqual({ lineno: 1, colno: 1 });
    expect(positionAt(text, 2)).toEqual({ lineno: 1, colno: 3 });
    expect(positionAt(text, 3)).toEqual({ lineno: 1, colno: 4 });
    expect(positionAt(text, 4)).toEqual({ lineno: 2, colno: 1 });
    expect(positionAt(text, 10)).toEqual({ lineno: 3, colno: 3 });
  });

  it("counts CRLF text the same, the \\r ending its own line", () => {
    const text = "ab\r\ncd";
    expect(positionAt(text, 4)).toEqual({ lineno: 2, colno: 1 });
    expect(positionAt(text, 2)).toEqual({ lineno: 1, colno: 3 });
  });

  it("finds a position deep in a one-line bundle", () => {
    const text = `${"x".repeat(61_203)}function f(){}`;
    expect(positionAt(text, 61_203)).toEqual({ lineno: 1, colno: 61_204 });
  });

  it("has none past the end, or for a negative or fractional offset", () => {
    const text = "abc";
    expect(positionAt(text, 3)).toBeNull();
    expect(positionAt(text, -1)).toBeNull();
    expect(positionAt(text, 1.5)).toBeNull();
  });
});

describe("positionFromEntry", () => {
  it("uses the line and column the browser gave", () => {
    expect(positionFromEntry({ sourceLine: 12, sourceColumn: 7 })).toEqual({
      lineno: 12,
      colno: 7,
      source: "source-line",
    });
    expect(positionFromEntry({ sourceLine: 12 })).toEqual({ lineno: 12, colno: 1, source: "source-line" });
  });

  it("has none when the browser gave only an offset", () => {
    expect(positionFromEntry({ sourceCharPosition: 40 })).toBeNull();
    expect(positionFromEntry({ sourceLine: 0 })).toBeNull();
  });
});

describe("ScriptPositions", () => {
  const APP_SCRIPT = "https://app.example.com/assets/index-3f9a.js";
  let body: string;
  let contentType: string;

  beforeEach(() => {
    window.location.href = "https://app.example.com/checkout?step=2#top";
    body = "line one\nconst f = () => {};\n";
    contentType = "application/javascript";
    fetchStub.mockReset();
    fetchStub.mockImplementation(async () => new Response(body, { status: 200, headers: { "content-type": contentType } }));
  });

  afterEach(() => {
    globalThis.fetch = fetchStub as unknown as typeof fetch;
    vi.restoreAllMocks();
    document.head.innerHTML = "";
  });

  const CDN_SCRIPT = "https://cdn.example.net/assets/vendor-91c2.js";
  // A tag in the page's head, as the app's HTML would have it.
  const pageLoads = (html: string) => document.head.insertAdjacentHTML("beforeend", html);

  const script = (overrides: Record<string, unknown> = {}) => ({
    sourceURL: APP_SCRIPT,
    sourceCharPosition: 15,
    ...overrides,
  });

  it("reads a same-origin script and turns the offset into a line and column", async () => {
    const positions = new ScriptPositions();
    await expect(positions.lookup(script())).resolves.toEqual({ lineno: 2, colno: 7, source: "script-text" });
    const [url, init] = fetchStub.mock.calls[0]!;
    expect(url).toBe("https://app.example.com/assets/index-3f9a.js");
    expect(init).toMatchObject({ cache: "force-cache", credentials: "same-origin" });
  });

  it("reads each position once per page", async () => {
    const positions = new ScriptPositions();
    await positions.lookup(script());
    await Promise.all([positions.lookup(script()), positions.lookup(script())]);
    expect(fetchStub).toHaveBeenCalledTimes(1);
    await expect(positions.lookup(script({ sourceCharPosition: 2 }))).resolves.toMatchObject({ lineno: 1, colno: 3 });
    expect(fetchStub).toHaveBeenCalledTimes(2);
  });

  it("reads with the fetch the page had when the SDK loaded, not a wrapper added later", async () => {
    const original = fetchStub as unknown as typeof fetch;
    const wrapper = vi.fn((input: RequestInfo | URL, init?: RequestInit) => original(new Request(input, init)));
    globalThis.fetch = wrapper as unknown as typeof fetch;
    await new ScriptPositions().lookup(script());
    expect(wrapper).not.toHaveBeenCalled();
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("doesn't read a cross-origin script the page loads without CORS: the read would fail in the console", async () => {
    pageLoads('<script src="https://cdn.example.net/widget.js"></script>');
    const positions = new ScriptPositions();
    const crossOrigin = script({ sourceURL: "https://cdn.example.net/widget.js" });
    expect(positions.canRead(crossOrigin)).toBe(false);
    await expect(positions.lookup(crossOrigin)).resolves.toBeNull();
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("reads a cross-origin classic script the page loads with crossorigin, but no other file of its origin", async () => {
    pageLoads(`<script crossorigin src="${CDN_SCRIPT}"></script>`);
    const positions = new ScriptPositions();
    await expect(positions.lookup(script({ sourceURL: CDN_SCRIPT }))).resolves.toMatchObject({ lineno: 2, colno: 7 });
    // Nothing says a script no element loads is a module the server allows reading.
    expect(positions.canRead(script({ sourceURL: "https://cdn.example.net/assets/chunk-77aa.js" }))).toBe(false);
  });

  it("doesn't read a classic script loaded without CORS from an origin the page loads modules from", async () => {
    pageLoads('<script type="module" src="https://cdn.example.net/assets/index-3f9a.js"></script>');
    pageLoads('<script src="https://cdn.example.net/legacy/widget.js"></script>');
    const positions = new ScriptPositions();
    const plain = script({ sourceURL: "https://cdn.example.net/legacy/widget.js" });
    expect(positions.canRead(plain)).toBe(false);
    await expect(positions.lookup(plain)).resolves.toBeNull();
    expect(fetchStub).not.toHaveBeenCalled();
    // The origin's modules are still read.
    expect(positions.canRead(script({ sourceURL: CDN_SCRIPT }))).toBe(true);
  });

  it("looks at the page's script elements once per script, and again for one it couldn't read only after a while", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const scan = vi.spyOn(document, "querySelectorAll");
      const positions = new ScriptPositions();
      const cdn = script({ sourceURL: CDN_SCRIPT });
      expect(positions.canRead(cdn)).toBe(false);
      await positions.lookup(cdn);
      expect(scan).toHaveBeenCalledTimes(1);

      // The page loads it later.
      pageLoads(`<script type="module" src="${CDN_SCRIPT}"></script>`);
      expect(positions.canRead(cdn)).toBe(false);
      vi.advanceTimersByTime(5_000);
      expect(positions.canRead(cdn)).toBe(true);
      expect(scan).toHaveBeenCalledTimes(2);
      await positions.lookup(cdn);
      expect(scan).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["a module script", '<script type="module" src="https://cdn.example.net/assets/index-3f9a.js"></script>'],
    ["a preloaded module", '<link rel="modulepreload" href="https://cdn.example.net/assets/index-3f9a.js">'],
  ])("reads a script from an origin the page loads %s from", async (_what, html) => {
    pageLoads(html);
    const positions = new ScriptPositions();
    // Another file of that origin: a chunk the entry script imported.
    await expect(positions.lookup(script({ sourceURL: CDN_SCRIPT }))).resolves.toEqual({
      lineno: 2,
      colno: 7,
      source: "script-text",
    });
    const [url, init] = fetchStub.mock.calls[0]!;
    expect(url).toBe(CDN_SCRIPT);
    // Without the page's cookies: `same-origin` sends none to another origin.
    expect(init).toMatchObject({ cache: "force-cache", credentials: "same-origin" });
  });

  it("keeps reading from an origin after its script element is removed", () => {
    pageLoads('<script type="module" src="https://cdn.example.net/assets/index-3f9a.js"></script>');
    const positions = new ScriptPositions();
    expect(positions.canRead(script({ sourceURL: CDN_SCRIPT }))).toBe(true);
    document.head.innerHTML = "";
    expect(positions.canRead(script({ sourceURL: CDN_SCRIPT }))).toBe(true);
  });

  it("after a read fails on one origin, still reads from another", async () => {
    pageLoads('<script type="module" src="https://cdn.example.net/assets/index-3f9a.js"></script>');
    fetchStub.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const positions = new ScriptPositions();
    await expect(positions.lookup(script({ sourceURL: CDN_SCRIPT }))).resolves.toBeNull();
    expect(positions.canRead(script({ sourceURL: CDN_SCRIPT, sourceCharPosition: 2 }))).toBe(false);
    await expect(positions.lookup(script())).resolves.toMatchObject({ lineno: 2, colno: 7 });
  });

  it("doesn't read the page itself, whose inline scripts count offsets from their own start", () => {
    vi.spyOn(performance, "getEntriesByType").mockReturnValue([
      { name: "https://app.example.com/checkout?step=2#top" },
    ] as unknown as PerformanceEntryList);
    const positions = new ScriptPositions();
    expect(positions.canRead(script({ sourceURL: "https://app.example.com/checkout?step=2" }))).toBe(false);
    // Nor the page the app was loaded as, nor its new route, after a route change.
    window.history.pushState({}, "", "/orders/1234#tab");
    expect(positions.canRead(script({ sourceURL: "https://app.example.com/checkout?step=2" }))).toBe(false);
    expect(positions.canRead(script({ sourceURL: "https://app.example.com/orders/1234" }))).toBe(false);
  });

  it("doesn't read without an offset past the start", () => {
    const positions = new ScriptPositions();
    expect(positions.canRead(script({ sourceCharPosition: 0 }))).toBe(false);
    expect(positions.canRead(script({ sourceCharPosition: -1 }))).toBe(false);
    expect(positions.canRead(script({ sourceCharPosition: undefined }))).toBe(false);
    expect(positions.canRead(script({ sourceURL: "" }))).toBe(false);
  });

  it("has no position when the server answers with an HTML page", async () => {
    contentType = "text/html; charset=utf-8";
    await expect(new ScriptPositions().lookup(script())).resolves.toBeNull();
  });

  it("has no position when the read fails, and reads no more from that origin on this page: a CSP may have refused it", async () => {
    fetchStub.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const positions = new ScriptPositions();
    await expect(positions.lookup(script())).resolves.toBeNull();
    expect(positions.canRead(script({ sourceCharPosition: 2 }))).toBe(false);
    await expect(positions.lookup(script({ sourceCharPosition: 2 }))).resolves.toBeNull();
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("gives up a read that stalls, and reads no more from that origin on this page", async () => {
    const stall = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(stall.signal);
    fetchStub.mockImplementationOnce(
      (_url: string, init: RequestInit) => new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)))
    );
    const positions = new ScriptPositions();
    const position = positions.lookup(script());
    expect(timeout).toHaveBeenCalledWith(POSITION_WAIT_MS);
    stall.abort(new DOMException("The operation timed out.", "TimeoutError"));
    await expect(position).resolves.toBeNull();
    expect(positions.canRead(script({ sourceCharPosition: 2 }))).toBe(false);
  });

  it("has no position past the end of the text", async () => {
    await expect(new ScriptPositions().lookup(script({ sourceCharPosition: 10_000 }))).resolves.toBeNull();
  });
});
