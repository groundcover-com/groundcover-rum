import { getElementTagName } from "@/privacy/element";

// `querySelectorAll` lists every match, so on a page with many repeated
// elements it walks the whole document to answer "one, or more than one?".
// These stop at the second match wherever it is cheap to find.

/** Whether `selector` matches exactly one element under `root`. */
export function matchesExactlyOne(root: Element, selector: string): boolean {
  if (isForm(root)) return root.querySelectorAll(selector).length === 1;
  const first = root.querySelector(selector);
  return first !== null && !hasMatchAfter(root, selector, first);
}

/** Whether `selector` matches at least two elements under `root`. */
export function matchesSeveral(root: Element, selector: string): boolean {
  if (isForm(root)) return root.querySelectorAll(selector).length > 1;
  const first = root.querySelector(selector);
  return first !== null && hasMatchAfter(root, selector, first);
}

// A field named "parentElement" can send the walk back into the form.
// Use the native tag getter because fields can also hide tagName, and forms
// moved from an iframe keep their original window's constructor.
function isForm(el: Element): boolean {
  return getElementTagName(el).toLowerCase() === "form";
}

function hasMatchAfter(root: Element, selector: string, first: Element): boolean {
  return hasMatchNearby(root, selector, first) || root.querySelectorAll(selector).length > 1;
}

// Repeated elements sit side by side (rows, items, cells), so the second match
// is usually inside the first, or in the element next to it or to one of its
// ancestors. Only when it isn't there is the whole subtree counted.
function hasMatchNearby(root: Element, selector: string, first: Element): boolean {
  if (isForm(first)) return false;
  if (first.querySelector(selector)) return true;
  for (let node: Element | null = first; node && node !== root && !isForm(node); node = node.parentElement) {
    const next = node.nextElementSibling;
    if (next && !isForm(next) && (next.matches(selector) || next.querySelector(selector))) return true;
  }
  return false;
}
