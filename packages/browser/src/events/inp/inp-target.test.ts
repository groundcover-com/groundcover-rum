import { afterEach, describe, expect, it } from "vitest";
import { ConfigManager } from "@groundcover/rum-core/config/config-manager";
import { describeInpTarget, parseInpTarget } from "./inp-target";

function configWith(privacy: Record<string, unknown> = {}): ConfigManager {
  const config = new ConfigManager();
  config.initialize({ appId: "app", options: { privacy } } as never);
  return config;
}

const describeNode = (node: Node | null, config = configWith({ level: "allow" })) =>
  describeInpTarget(config)(node);

describe("describeInpTarget", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    history.replaceState(null, "", "/");
  });

  it("describes the control pressed, with its role, name and the page it's on", () => {
    history.replaceState(null, "", "/logs?query=1");
    document.body.innerHTML = `<div id="toolbar"><button class="run css-9f8e7d" aria-label="Run query"><svg></svg><span>Run</span></button></div>`;

    const described = parseInpTarget(describeNode(document.querySelector("span")));

    expect(described).toEqual({
      selector: 'button.run[aria-label="Run query"]',
      role: "button",
      name: "Run query",
      path: "/logs",
    });
  });

  it("masks the name and keeps label values out of the selector when the control is private", () => {
    document.body.innerHTML = `<button data-private aria-label="Pay 4111 1111" title="card">Pay</button>`;

    const described = parseInpTarget(
      describeNode(document.querySelector("button"), configWith({ level: "mask-sensitive" }))
    );

    expect(described.name).toBe("*");
    expect(described.selector).not.toContain("4111");
    expect(described.selector).not.toContain("card");
    expect(described.role).toBe("button");
  });

  it("leaves a node that isn't an element to web-vitals", () => {
    document.body.innerHTML = `<p>text</p>`;

    expect(describeNode(null)).toBeUndefined();
    expect(describeNode(document.querySelector("p")!.firstChild)).toBeUndefined();
  });
});

describe("parseInpTarget", () => {
  it("keeps web-vitals' own selector when the hook didn't make one", () => {
    expect(parseInpTarget("html>body>div#root>button")).toEqual({
      selector: "html>body>div#root>button",
      role: "",
      name: "",
      path: "",
    });
    expect(parseInpTarget(undefined).selector).toBe("");
  });

  it("reads only strings back", () => {
    expect(parseInpTarget('{"selector":"#a","role":7}')).toEqual({ selector: "#a", role: "", name: "", path: "" });
    expect(parseInpTarget("{not json").selector).toBe("{not json");
  });
});
