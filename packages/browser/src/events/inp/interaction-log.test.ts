import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigManager } from "@groundcover/rum-core/config/config-manager";
import { controlSelector, InteractionLog } from "./interaction-log";

function configWith(privacy: Record<string, unknown> = { level: "allow" }): ConfigManager {
  const config = new ConfigManager();
  config.initialize({ appId: "app", options: { privacy } } as never);
  return config;
}

// Dispatches an input as the browser would and returns its time, the key
// Event Timing's start time matches. `at` sets that time, for inputs that a
// test needs further apart than the test runs them.
function press(element: Element, type: "pointerdown" | "keydown" = "pointerdown", at?: number): number {
  const event = new Event(type, { bubbles: true, cancelable: true });
  if (at !== undefined) Object.defineProperty(event, "timeStamp", { value: at });
  element.dispatchEvent(event);
  return event.timeStamp;
}

describe("InteractionLog", () => {
  let log: InteractionLog;

  const start = (config = configWith()) => {
    log = new InteractionLog(config);
    log.start();
  };

  beforeEach(() => {
    history.replaceState(null, "", "/logs");
  });

  afterEach(() => {
    log?.stop();
    document.body.innerHTML = "";
    history.replaceState(null, "", "/");
  });

  it("describes the control pressed and the page, before the app's handlers run", () => {
    start();
    document.body.innerHTML = `<a class="flex rac-hover:text-primary" href="/traces"><span>Traces</span></a>`;
    const link = document.querySelector("a")!;
    // The app navigates and stops the event in its own handler.
    link.addEventListener("pointerdown", (event) => {
      event.stopPropagation();
      history.pushState(null, "", "/traces");
    });

    const time = press(document.querySelector("span")!);

    expect(log.at(time)?.target).toEqual({ selector: "a.flex", role: "link", name: "Traces", path: "/logs" });
  });

  it("keeps the control after the press removes it", () => {
    start();
    document.body.innerHTML = `<div role="menu"><div role="menuitem" class="option">Last hour</div></div>`;
    const option = document.querySelector('[role="menuitem"]')!;
    option.addEventListener("pointerdown", () => option.closest('[role="menu"]')!.remove());

    const time = press(option);

    expect(log.at(time)?.target).toMatchObject({ selector: "div.option", role: "menuitem", name: "Last hour" });
  });

  it("answers for a later moment of the same interaction, not for one before any input", () => {
    start();
    document.body.innerHTML = `<button id="save">Save</button><button id="cancel">Cancel</button>`;

    press(document.querySelector("#save")!, "pointerdown", 1_000);
    press(document.querySelector("#cancel")!, "pointerdown", 2_000);

    expect(log.at(950)?.target).toBeUndefined();
    // The pointerup of the Save press, 14 ms after its pointerdown.
    expect(log.at(1_014)?.target.selector).toBe("#save");
    expect(log.at(2_000)?.target.selector).toBe("#cancel");
  });

  it("masks the name, as DOM events do", () => {
    start(configWith({ level: "mask-sensitive" }));
    document.body.innerHTML = `<button data-private aria-label="Pay 4111">Pay</button>`;

    const time = press(document.querySelector("button")!);

    expect(log.at(time)?.target).toMatchObject({ selector: "button", role: "button", name: "*" });
  });

  it("keeps one entry while the user types in one control", () => {
    start();
    document.body.innerHTML = `<input aria-label="Search" class="search">`;
    const input = document.querySelector("input")!;

    const first = press(input, "keydown");
    const last = [1, 2, 3].map(() => press(input, "keydown")).at(-1)!;

    expect((log as unknown as { entries: unknown[] }).entries).toHaveLength(1);
    expect(log.at(last)?.target).toEqual(log.at(first)?.target);
    expect(log.at(last)?.target.name).toBe("Search");
  });

  it("stops listening when stopped", () => {
    start();
    document.body.innerHTML = `<button id="save">Save</button>`;
    log.stop();

    expect(log.at(press(document.querySelector("button")!))).toBeUndefined();
  });
});

describe("controlSelector", () => {
  const control = (html: string): Element => {
    document.body.innerHTML = html;
    return document.body.firstElementChild!;
  };

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("keeps a utility-class control short: two plain classes, no variants or arbitrary values", () => {
    const link = control(
      `<a class="rac-hover:text-primary flex w-full before:content-[attr(x)] caret-(--c) w-1/2 cursor-pointer items-center" href="/traces">Traces</a>`
    );

    expect(controlSelector(link)).toBe("a.flex.w-full");
  });

  it("uses an id unless it looks generated", () => {
    expect(controlSelector(control(`<button id="save" class="btn">Save</button>`))).toBe("#save");
    expect(controlSelector(control(`<button id="react-aria2555275993-_r_17u_" class="btn">Open</button>`))).toBe(
      "button.btn"
    );
  });

  it("drops classes that hold a digit", () => {
    expect(controlSelector(control(`<button class="css-1x2y3z p-2 btn">Go</button>`))).toBe("button.btn");
  });

  it("adds data-testid, name and type, never label text", () => {
    const input = control(
      `<input class="field" type="radio" name="display" data-testid="display-data" aria-label="Data" title="Show data">`
    );

    expect(controlSelector(input)).toBe('input.field[data-testid="display-data"][name="display"][type="radio"]');
  });
});
