import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isSdkRequestInit } from "../../common/sdk-request";
import { positionAt, positionFromEntry, ScriptPositions } from "./script-positions";

describe("positionAt", () => {
  it("counts lines and columns from 1, as V8 does", () => {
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
  const savedFetch = globalThis.fetch;
  const APP_SCRIPT = "https://app.example.com/assets/index-3f9a.js";
  let fetchStub: ReturnType<typeof vi.fn>;
  let body: string;
  let contentType: string;
  let appScript: HTMLScriptElement;

  beforeEach(() => {
    window.location.href = "https://app.example.com/checkout?step=2#top";
    body = "line one\nconst f = () => {};\n";
    contentType = "application/javascript";
    fetchStub = vi.fn(async () => new Response(body, { status: 200, headers: { "content-type": contentType } }));
    globalThis.fetch = fetchStub as unknown as typeof fetch;
    // The page loaded its bundle with a <script src>.
    appScript = document.createElement("script");
    appScript.type = "text/plain";
    appScript.src = APP_SCRIPT;
    document.head.appendChild(appScript);
  });

  afterEach(() => {
    globalThis.fetch = savedFetch;
    appScript.remove();
    vi.restoreAllMocks();
  });

  // A response whose body arrives in these chunks, counting how many were read.
  const streamed = (chunks: string[]) => {
    let pulled = 0;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled === chunks.length) return controller.close();
        controller.enqueue(encoder.encode(chunks[pulled++]!));
      },
    });
    return { response: new Response(stream, { headers: { "content-type": contentType } }), pulled: () => pulled };
  };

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
    // Marked as the SDK's own, so the network listener neither reports nor traces it.
    expect(isSdkRequestInit(init)).toBe(true);
  });

  it("reads each position once per page", async () => {
    const positions = new ScriptPositions();
    await positions.lookup(script());
    await Promise.all([positions.lookup(script()), positions.lookup(script())]);
    expect(fetchStub).toHaveBeenCalledTimes(1);
    await expect(positions.lookup(script({ sourceCharPosition: 2 }))).resolves.toMatchObject({ lineno: 1, colno: 3 });
    expect(fetchStub).toHaveBeenCalledTimes(2);
  });

  it("reads only as far as the offset", async () => {
    const body = streamed(["line one\nconst f", " = () => {};\n", "more();\n"]);
    fetchStub.mockResolvedValueOnce(body.response);
    await expect(new ScriptPositions().lookup(script())).resolves.toMatchObject({ lineno: 2, colno: 7 });
    expect(body.pulled()).toBeLessThan(3);
  });

  it("counts lines across chunk edges", async () => {
    // A newline ends the first chunk, and the offset is the next chunk's first character.
    fetchStub.mockResolvedValueOnce(streamed(["ab\n", "cd\n", "ef"]).response);
    await expect(new ScriptPositions().lookup(script({ sourceCharPosition: 6 }))).resolves.toMatchObject({
      lineno: 3,
      colno: 1,
    });
    fetchStub.mockResolvedValueOnce(streamed(["ab\n", "cd\n", "ef"]).response);
    await expect(new ScriptPositions().lookup(script({ sourceCharPosition: 5 }))).resolves.toMatchObject({
      lineno: 2,
      colno: 3,
    });
  });

  it("reads with the fetch the page had when the SDK started, not a wrapper added later", async () => {
    const positions = new ScriptPositions();
    const original = fetchStub as unknown as typeof fetch;
    const wrapper = vi.fn((input: RequestInfo | URL, init?: RequestInit) => original(new Request(input, init)));
    globalThis.fetch = wrapper as unknown as typeof fetch;
    await positions.lookup(script());
    expect(wrapper).not.toHaveBeenCalled();
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("reads a script the browser fetched as one, such as a module import", async () => {
    appScript.remove();
    const chunk = "https://app.example.com/assets/route-77c1.js";
    vi.spyOn(performance, "getEntriesByName").mockImplementation((name) =>
      name === chunk ? ([{ initiatorType: "script" }] as unknown as PerformanceEntryList) : []
    );
    const positions = new ScriptPositions();
    expect(positions.canRead(script({ sourceURL: chunk }))).toBe(true);
    expect(positions.canRead(script())).toBe(false);
  });

  it("doesn't read a same-origin URL only the app fetched", () => {
    appScript.remove();
    vi.spyOn(performance, "getEntriesByName").mockReturnValue([
      { initiatorType: "fetch" },
      { initiatorType: "xmlhttprequest" },
    ] as unknown as PerformanceEntryList);
    expect(new ScriptPositions().canRead(script())).toBe(false);
  });

  it("doesn't read a cross-origin script", async () => {
    const positions = new ScriptPositions();
    const crossOrigin = script({ sourceURL: "https://cdn.example.net/widget.js" });
    expect(positions.canRead(crossOrigin)).toBe(false);
    await expect(positions.lookup(crossOrigin)).resolves.toBeNull();
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("doesn't read the page itself, whose inline scripts count offsets from their own start", () => {
    const positions = new ScriptPositions();
    expect(positions.canRead(script({ sourceURL: "https://app.example.com/checkout?step=2" }))).toBe(false);
    // Nor the page the app was loaded as, after a route change.
    window.history.pushState({}, "", "/orders/1234");
    expect(positions.canRead(script({ sourceURL: "https://app.example.com/checkout?step=2" }))).toBe(false);
  });

  it("doesn't read without an offset", () => {
    const positions = new ScriptPositions();
    expect(positions.canRead(script({ sourceCharPosition: -1 }))).toBe(false);
    expect(positions.canRead(script({ sourceCharPosition: undefined }))).toBe(false);
    expect(positions.canRead(script({ sourceURL: "" }))).toBe(false);
  });

  it("has no position when the server answers with an HTML page", async () => {
    contentType = "text/html; charset=utf-8";
    await expect(new ScriptPositions().lookup(script())).resolves.toBeNull();
  });

  it("has no position when the read fails, and reads no more on this page: a CSP may have refused it", async () => {
    fetchStub.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const positions = new ScriptPositions();
    await expect(positions.lookup(script())).resolves.toBeNull();
    expect(positions.canRead(script({ sourceCharPosition: 2 }))).toBe(false);
    await expect(positions.lookup(script({ sourceCharPosition: 2 }))).resolves.toBeNull();
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("has no position past the end of the text", async () => {
    await expect(new ScriptPositions().lookup(script({ sourceCharPosition: 10_000 }))).resolves.toBeNull();
  });
});
