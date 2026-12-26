import { afterEach, describe, expect, it, vi } from "vitest";
import { matchesExactlyOne, matchesSeveral } from "./match-count";

const root = document.createElement("div");
const render = (html: string) => {
  root.innerHTML = html;
  return root;
};

// In a browser, a form's field hides the form's own member of the same name.
// The test DOM doesn't do that by itself.
const renderWithNamedFields = (html: string) => {
  render(html);
  root.querySelectorAll("form").forEach((form) =>
    form.querySelectorAll("input").forEach((field) =>
      Object.defineProperty(form, field.name, { value: field }),
    ),
  );
  return root;
};

describe("match-count", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["no match", "<p></p>", 0],
    ["one match", "<ul><li></li></ul>", 1],
    ["a match beside the first", "<li></li><li></li>", 2],
    ["a match nested in the first", "<li><ul><li></li></ul></li>", 2],
    ["a match beside an ancestor of the first", "<ul><li></li></ul><ul><li></li></ul>", 2],
    ["a match further away", "<li></li><p></p><p></p><div><li></li></div>", 2],
  ])("counts %s", (_name, html, count) => {
    render(html);
    expect(root.querySelectorAll("li")).toHaveLength(count);
    expect(matchesExactlyOne(root, "li")).toBe(count === 1);
    expect(matchesSeveral(root, "li")).toBe(count > 1);
  });

  describe.each(["parentElement", "nextElementSibling", "matches", "querySelector"])(
    "with a form field named %s",
    (name) => {
      const form = `<form><input name="${name}"></form>`;

      it.each([
        ["the field", form, "input", 1],
        ["the form", form, "form", 1],
        ["an element before the form", `<p></p>${form}`, "p", 1],
        ["fields of two forms", `${form}<p></p>${form}`, "input", 2],
      ])("counts %s", (_case, html, selector, count) => {
        renderWithNamedFields(html);
        expect(matchesExactlyOne(root, selector)).toBe(count === 1);
        expect(matchesSeveral(root, selector)).toBe(count > 1);
      });

      it("counts under the form itself", () => {
        const formRoot = renderWithNamedFields(
          `<form><input name="${name}"><button></button></form>`,
        ).querySelector("form")!;
        expect(matchesExactlyOne(formRoot, "button")).toBe(true);
        expect(matchesSeveral(formRoot, "input, button")).toBe(true);
      });
    },
  );

  it("ignores matches outside the root", () => {
    const outer = document.createElement("div");
    outer.innerHTML = "<section><li></li></section><li></li>";
    expect(matchesExactlyOne(outer.firstElementChild!, "li")).toBe(true);
  });

  it.each([
    ["one match", matchesExactlyOne, true],
    ["multiple matches", matchesSeveral, false],
  ])("scans a form only once when checking for %s", (_case, matches, expected) => {
    const form = render("<form><button>Buy</button></form>").querySelector("form")!;
    const listAll = vi.spyOn(form, "querySelectorAll");
    expect(matches(form, "button")).toBe(expected);
    expect(listAll).toHaveBeenCalledOnce();
  });

  it("doesn't list every match when the elements repeat", () => {
    render("<ul><li></li></ul>".repeat(50));
    const listAll = vi.spyOn(root, "querySelectorAll");
    expect(matchesSeveral(root, "li")).toBe(true);
    expect(listAll).not.toHaveBeenCalled();
  });
});
