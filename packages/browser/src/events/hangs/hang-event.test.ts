import { describe, expect, it } from "vitest";
import { resolvePrivacy } from "@groundcover/rum-core/privacy/config";
import { creditedScript, hangAttributes, hangGroup, routeOf, safeScriptText, type HangReport } from "./hang-event";

const MASKED = resolvePrivacy({});
const ALLOW = resolvePrivacy({ privacy: { level: "allow" } } as never);

const frameReport = (overrides: Partial<HangReport> = {}): HangReport => {
  const heaviest = {
    duration: 3_051,
    invoker: "BUTTON#checkout.onclick",
    invokerType: "event-listener",
    sourceURL: "https://app.example.com/assets/index-3f9a.js",
    sourceFunctionName: "applyFilters",
    sourceCharPosition: 61_204,
  };
  return {
    detector: "long-animation-frame",
    kind: "blocked",
    startedAtMs: 1_764_671_234_123.4,
    blockedMs: 3_140.2,
    frameDurationMs: 3_140.2,
    pausedMs: 0,
    blockingDurationMs: 3_090,
    scripts: [{ duration: 20, invoker: "Window.requestAnimationFrame", invokerType: "user-callback" }, heaviest],
    heaviest,
    ...overrides,
  };
};

describe("routeOf", () => {
  it("replaces every path segment that holds a digit", () => {
    expect(routeOf({ pathname: "/orders/1234/items" })).toBe("/orders/#/items");
    expect(routeOf({ pathname: "/u/3f9a2b-77c1" })).toBe("/u/#");
    expect(routeOf({ pathname: "/checkout" })).toBe("/checkout");
  });

  it("uses a #/ route over the path, without its query", () => {
    expect(routeOf({ pathname: "/", hash: "#/orders/12?tab=1" })).toBe("/orders/#");
    expect(routeOf({ pathname: "/app", hash: "#section" })).toBe("/app");
  });

  it("falls back to / with no location", () => {
    expect(routeOf(undefined)).toBe("/");
  });
});

describe("safeScriptText", () => {
  it("redacts sensitive query values in a URL inside the invoker", () => {
    const invoker = "IMG[src=https://cdn.example.com/a.png?token=abc123&w=2].onload";
    const safe = safeScriptText(invoker, MASKED);
    expect(safe).not.toContain("abc123");
    expect(safe).toContain("w=2");
    expect(safe.startsWith("IMG[src=https://cdn.example.com/a.png?")).toBe(true);
  });

  it("leaves URLs as they are when privacy allows", () => {
    const invoker = "IMG[src=https://cdn.example.com/a.png?token=abc123].onload";
    expect(safeScriptText(invoker, ALLOW)).toBe(invoker);
  });

  it("drops the content of a data: URL", () => {
    expect(safeScriptText("IMG[src=data:image/png;base64,iVBORw0KGgo].onload", ALLOW)).toBe("IMG[src=data:…].onload");
  });

  it("caps its length", () => {
    expect(safeScriptText(`DIV#${"a".repeat(1_000)}.onclick`, MASKED).length).toBe(300);
  });
});

describe("hangAttributes", () => {
  it("shapes a long frame as an unhandled AppHang credited to its heaviest script", () => {
    const attributes = hangAttributes(frameReport(), {
      route: "/checkout",
      privacy: MASKED,
      position: { lineno: 3, colno: 18_342, source: "script-text" },
    });
    expect(attributes).toMatchObject({
      error_type: "AppHang",
      error_handled: false,
      error_message: "Page stopped responding",
      error_fingerprint: "AppHang",
      error_stacktrace: [
        {
          filename: "https://app.example.com/assets/index-3f9a.js",
          function: "applyFilters",
          lineno: 3,
          colno: 18_342,
        },
      ],
      error_metadata: {
        detector: "long-animation-frame",
        kind: "blocked",
        cause: "script",
        route: "/checkout",
        script_invoker_type: "event-listener",
        script_function: "applyFilters",
        hang_duration_ms: 3_140,
        frame_duration_ms: 3_140,
        paused_ms: 0,
        blocking_duration_ms: 3_090,
        hang_started_at: 1_764_671_234_123,
        recovered: true,
        position: "script-text",
      },
    });
    const scripts = attributes.error_metadata!.scripts as Array<Record<string, unknown>>;
    expect(scripts.map((script) => script.invoker)).toEqual(["BUTTON#checkout.onclick", "Window.requestAnimationFrame"]);
    expect(scripts[0]).toMatchObject({ invoker_type: "event-listener", source_char_position: 61_204, duration_ms: 3_051 });
  });

  it("sends the frame's five longest scripts, longest first, with their timings", () => {
    const scripts = Array.from({ length: 7 }, (_, i) => ({ duration: i * 100.4, invoker: `s${i}` }));
    scripts[6] = { ...scripts[6]!, pauseDuration: 100.2, forcedStyleAndLayoutDuration: 20.7, sourceCharPosition: 9 } as never;
    const sent = hangAttributes(frameReport({ scripts }), { route: "/", privacy: MASKED, position: null }).error_metadata!
      .scripts as Array<Record<string, unknown>>;
    expect(sent.map((script) => script.invoker)).toEqual(["s6", "s5", "s4", "s3", "s2"]);
    expect(sent[0]).toEqual({
      invoker: "s6",
      invoker_type: "",
      source_url: "",
      source_function: "",
      source_char_position: 9,
      duration_ms: 602,
      paused_ms: 100,
      forced_style_and_layout_ms: 21,
    });
    expect(sent[1]).toMatchObject({ paused_ms: 0, forced_style_and_layout_ms: 0, source_char_position: -1 });
  });

  it("redacts a script URL's query in the scripts, but keeps the frame's file as is for source maps", () => {
    const heaviest = { duration: 3_051, invoker: "s", sourceURL: "https://app.example.com/a.js?token=abc123" };
    const attributes = hangAttributes(frameReport({ scripts: [heaviest], heaviest }), {
      route: "/",
      privacy: MASKED,
      position: null,
    });
    const [script] = attributes.error_metadata!.scripts as Array<Record<string, unknown>>;
    expect(script!.source_url).not.toContain("abc123");
    expect(attributes.error_stacktrace?.[0]?.filename).toBe("https://app.example.com/a.js?token=abc123");
  });

  it("sends the frame without a position when there is none", () => {
    const attributes = hangAttributes(frameReport(), { route: "/", privacy: MASKED, position: null });
    expect(attributes.error_stacktrace).toEqual([
      expect.objectContaining({ lineno: 0, colno: 0, function: "applyFilters" }),
    ]);
    expect(attributes.error_metadata!.position).toBe("none");
  });

  it("names an anonymous function as such", () => {
    const report = frameReport();
    report.heaviest = { ...report.heaviest!, sourceFunctionName: "" };
    const attributes = hangAttributes(report, { route: "/", privacy: MASKED, position: null });
    expect(attributes.error_fingerprint).toBe("AppHang");
  expect(attributes.error_metadata).toMatchObject({ cause: "script", route: "/", script_invoker_type: "event-listener", script_function: "anonymous" });
  });

  it("groups an anonymous timer or promise callback by what called it", () => {
    const report = frameReport();
    report.heaviest = { ...report.heaviest!, sourceFunctionName: "", invokerType: "resolve-promise", invoker: "Response.json.then" };
    const attributes = hangAttributes(report, { route: "/", privacy: MASKED, position: null });
    expect(attributes.error_fingerprint).toBe("AppHang");
    expect(attributes.error_metadata).toMatchObject({ cause: "script", route: "/", script_invoker_type: "resolve-promise", script_function: "Response.json.then" });
    // The frame still says what the function is called: nothing.
    expect(attributes.error_stacktrace?.[0]?.function).toBe("anonymous");
  });

  it("credits the longest script only when it ran for at least half of the hang", () => {
    const heaviest = { duration: 1_600, sourceURL: "https://app.example.com/a.js", sourceFunctionName: "f" };
    expect(creditedScript(frameReport({ blockedMs: 3_200, heaviest }))).toBe(heaviest);
    expect(creditedScript(frameReport({ blockedMs: 3_201, heaviest }))).toBeUndefined();
    // Time it spent in an alert() isn't it running.
    expect(creditedScript(frameReport({ blockedMs: 3_200, heaviest: { ...heaviest, pauseDuration: 1 } }))).toBeUndefined();
    expect(creditedScript(frameReport({ heaviest: undefined }))).toBeUndefined();
  });

  it("doesn't blame a script that ran for a moment of a long render: no frame, grouped as rendering", () => {
    const heaviest = {
      duration: 48,
      invoker: "#document.onkeydown",
      invokerType: "event-listener",
      sourceURL: "https://app.example.com/assets/ui-2b1c.js",
      sourceFunctionName: "onKeyDown",
      sourceCharPosition: 22_540,
    };
    const attributes = hangAttributes(
      frameReport({ blockedMs: 2_045, frameDurationMs: 2_123, blockingDurationMs: 1_995, renderMs: 2_060, scripts: [heaviest], heaviest }),
      { route: "/explore", privacy: MASKED, position: null }
    );
    expect(attributes.error_fingerprint).toBe("AppHang");
    expect(attributes.error_metadata).toMatchObject({ cause: "rendering", route: "/explore" });
    expect(attributes.error_stacktrace).toEqual([]);
    expect(attributes.error_metadata).toMatchObject({ position: "none", render_duration_ms: 2_060 });
    // What ran is still there to read.
    expect(attributes.error_metadata!.scripts).toEqual([expect.objectContaining({ source_function: "onKeyDown", duration_ms: 48 })]);
  });

  it("groups a hang neither a script nor rendering explains as unattributed", () => {
    const heaviest = { duration: 48, invokerType: "event-listener", sourceURL: "https://app.example.com/a.js" };
    const attributes = hangAttributes(frameReport({ blockedMs: 2_045, renderMs: 30, scripts: [heaviest], heaviest }), {
      route: "/explore",
      privacy: MASKED,
      position: null,
    });
    expect(attributes.error_fingerprint).toBe("AppHang");
    expect(attributes.error_metadata).toMatchObject({ cause: "unattributed", route: "/explore" });
    expect(attributes.error_stacktrace).toEqual([]);
  });

  it("shapes a frame that was slow to be drawn as its own kind, with no script to blame", () => {
    const attributes = hangAttributes(
      frameReport({ kind: "slow-frame", blockedMs: 2_814, frameDurationMs: 2_814, blockingDurationMs: 0, renderMs: 4 }),
      { route: "/tenants/join", privacy: MASKED, position: null }
    );
    expect(attributes).toMatchObject({
      error_type: "AppHang",
      error_message: "Page stopped responding",
      error_fingerprint: "AppHang",
      error_stacktrace: [],
      error_metadata: { kind: "slow-frame", cause: "slow-frame", route: "/tenants/join", hang_duration_ms: 2_814, frame_duration_ms: 2_814, blocking_duration_ms: 0, position: "none" },
    });
  });

  it("groups a frame with no script by its duration: style, layout or paint took the time", () => {
    const attributes = hangAttributes(frameReport({ scripts: [], heaviest: undefined }), {
      route: "/feed",
      privacy: MASKED,
      position: null,
    });
    expect(attributes.error_fingerprint).toBe("AppHang");
    expect(attributes.error_metadata).toMatchObject({ cause: "rendering", route: "/feed" });
    expect(attributes.error_stacktrace).toEqual([]);
  });

  it("gives every hang one message and one fingerprint, whatever it is, so a list of exceptions shows them as one", () => {
    const context = { route: "/feed", privacy: MASKED, position: null };
    const hangs = [
      hangAttributes(frameReport(), context),
      hangAttributes(frameReport({ blockedMs: 5_000 }), { ...context, route: "/checkout" }),
      hangAttributes(frameReport({ kind: "slow-frame" }), context),
      hangAttributes(frameReport({ scripts: [], heaviest: undefined }), context),
      hangAttributes({ detector: "timer-gap", kind: "blocked", startedAtMs: 1_000, blockedMs: 2_400 }, context),
    ];
    expect(new Set(hangs.map((hang) => `${hang.error_type}|${hang.error_message}|${hang.error_fingerprint}`))).toEqual(
      new Set(["AppHang|Page stopped responding|AppHang"])
    );
    // What tells them apart is in the metadata.
    expect(hangs.map((hang) => hang.error_metadata!.cause)).toEqual(["script", "script", "slow-frame", "rendering", "timer"]);
  });

  it("tells the limiter which hangs are the same one again: the cause on the route, with the script or the duration", () => {
    const context = { route: "/feed", privacy: MASKED };
    expect(hangGroup(frameReport(), context)).toBe("event-listener:/feed:applyFilters");
    expect(hangGroup(frameReport({ blockedMs: 5_000 }), context)).toBe("event-listener:/feed:applyFilters");
    expect(hangGroup(frameReport({ kind: "slow-frame" }), context)).toBe("slow-frame:/feed:3s");
    expect(hangGroup(frameReport({ scripts: [], heaviest: undefined }), context)).toBe("rendering:/feed:3s");
    expect(hangGroup({ detector: "timer-gap", kind: "blocked", startedAtMs: 0, blockedMs: 2_400 }, context)).toBe("timer:/feed:2s");
  });

  it("shapes a timer-probe hang with no frames, grouped by route and duration", () => {
    const attributes = hangAttributes(
      { detector: "timer-gap", kind: "blocked", startedAtMs: 1_000, blockedMs: 2_400, precisionMs: 1_000 },
      { route: "/feed", privacy: MASKED, position: null }
    );
    expect(attributes).toMatchObject({
      error_type: "AppHang",
      error_fingerprint: "AppHang",
      error_stacktrace: [],
      error_message: "Page stopped responding",
      error_metadata: { detector: "timer-gap", kind: "blocked", cause: "timer", route: "/feed", precision_ms: 1_000, hang_duration_ms: 2_400 },
    });
    expect(attributes.error_metadata).not.toHaveProperty("scripts");
  });
});
