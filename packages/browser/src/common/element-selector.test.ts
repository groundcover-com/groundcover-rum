import { afterEach, describe, expect, it } from "vitest";
import { elementSelector } from "./element-selector";

// The DOM listener's tests cover the selector's general rules (escaping,
// options, hostile elements); these cover what INP adds.
describe("elementSelector", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("names a child under its parent's id, not the parent alone", () => {
    document.body.innerHTML = `<div id="sidebar"><button class="item">A</button><button class="item">B</button></div><button class="item">C</button>`;
    const second = document.querySelectorAll("#sidebar > button")[1]!;

    const selector = elementSelector(second);

    expect(document.querySelectorAll(selector)).toHaveLength(2);
    expect(selector.startsWith("#sidebar > ")).toBe(true);
  });

  it("with stableOnly, leaves out ids and classes that hold a digit", () => {
    document.body.innerHTML = `<nav class="side"><button id="react-aria2555275993-_r_17u_" class="btn css-1x2y3z" aria-label="Open">Open</button></nav>`;
    const button = document.querySelector("button")!;

    expect(elementSelector(button, { stableOnly: true })).toBe('button.btn[aria-label="Open"]');
    expect(elementSelector(button)).toBe("#react-aria2555275993-_r_17u_");
  });

  it("with stableOnly, still uses an id without a digit", () => {
    document.body.innerHTML = `<button id="save" class="btn">Save</button>`;

    expect(elementSelector(document.querySelector("button"), { stableOnly: true })).toBe("#save");
  });
});
