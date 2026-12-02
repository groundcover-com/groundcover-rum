import { getElementTagName } from "@/privacy/element";
import { cssIdentifier, cssStringValue } from "./css-escape";

/** Attributes that say what an element is, never what it says: for an element whose text is masked. */
export const STRUCTURAL_ATTRIBUTES = ["id", "class", "name", "type"];

const DEFAULT_ATTRIBUTES = ["id", "class", "name", "aria-label", "type", "title", "alt"];

// An id or class with a digit is usually generated (React's `useId`, CSS
// modules, `react-aria123-…`): it differs on every load, so it can't group.
const isGenerated = (value: string): boolean => /\d/.test(value);

/**
 * A CSS selector for `element`: its id when it has one, or its tag, classes and
 * attributes, with parents added until it matches one element under `root`.
 * `stableOnly` leaves out ids and classes that look generated, for a selector
 * that names the same element on every load.
 */
export function elementSelector(
  element: Element | null,
  options: {
    root?: Element;
    maxAttempts?: number;
    priorityAttributes?: string[];
    stableOnly?: boolean;
  } = {}
): string {
  if (!element || !element.nodeType || element.nodeType !== Node.ELEMENT_NODE) {
    return "";
  }

  const root = options.root || document.body || document.documentElement;
  const maxAttempts = options.maxAttempts || 10;
  const priorityAttributes = options.priorityAttributes || DEFAULT_ATTRIBUTES;
  const keep = (value: string) => !(options.stableOnly && isGenerated(value));

  if (getElementTagName(element).toLowerCase() === "html") {
    return "html";
  }

  let selector = "";
  let attempts = 0;
  let currentElement: Element | null = element;
  const selectorParts: string[] = [];

  while (
    currentElement &&
    currentElement !== root &&
    currentElement !== document.documentElement &&
    attempts < maxAttempts
  ) {
    let part = getElementTagName(currentElement).toLowerCase();

    try {
      const id = currentElement.getAttribute("id");
      if (id && /^[a-zA-Z][\w-]*$/.test(id) && keep(id)) {
        return [`#${id}`, ...selectorParts].join(" > ");
      }

      if (currentElement.classList?.length) {
        const safeClasses = Array.from(currentElement.classList)
          .filter((c) => c && typeof c === "string" && keep(c))
          .map((c) => `.${cssIdentifier(c)}`);

        if (safeClasses.length) {
          part += safeClasses.join("");
        }
      }

      for (const attr of priorityAttributes) {
        if (attr === "id" || attr === "class") continue;

        try {
          const value = currentElement.getAttribute(attr);
          if (value) {
            part += `[${attr}="${cssStringValue(value)}"]`;
          }
        } catch {
          // skip this attribute if there's an error
        }
      }
    } catch {
      part = getElementTagName(currentElement).toLowerCase() || "*";
    }

    selectorParts.unshift(part || "*");
    selector = selectorParts.join(" > ");

    try {
      const matches = root.querySelectorAll(selector);
      if (matches.length === 1) {
        return selector;
      }
    } catch {
      selectorParts.shift();
      selector = selectorParts.join(" > ");
    }

    try {
      currentElement = currentElement.parentElement;
    } catch {
      break;
    }

    attempts++;
  }

  return selector || "*";
}
