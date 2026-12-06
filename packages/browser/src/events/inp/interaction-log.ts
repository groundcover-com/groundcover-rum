import type { ConfigManager } from "@groundcover/rum-core/config/config-manager";
import { handleError } from "@groundcover/rum-core/common/error-handler";
import { getAccessibilityInfo, getActionableElement, shouldMaskTarget } from "@/common/accessibility";
import { epochMs } from "@/common/clock";
import { cssIdentifier, cssStringValue } from "@/common/css-escape";
import { _globalThis } from "@/common/global";
import { makeWebViewProvider } from "@/platform/web-platform";
import { getElementTagName, safeGetAttribute } from "@/privacy/element";
import { resolveWebPrivacy } from "@/privacy/web-privacy";

/** What an interaction was on: the control and the page. */
export interface InteractionTarget {
  selector: string;
  role: string;
  name: string;
  path: string;
}

const INPUTS = ["pointerdown", "keydown"] as const;
const LISTENER_OPTIONS = { capture: true, passive: true } as const;
// The list grows only when the control or the page changes, so this covers
// many more interactions than entries. An interaction older than the oldest
// entry is sent without a target.
const MAX_ENTRIES = 100;
// Event Timing's start time is the event's timeStamp; the margin absorbs any
// rounding between the two.
const MATCH_MARGIN_MS = 1;

// An id or class with a digit is usually generated (React's `useId`, CSS
// modules, `react-aria123-…`) and differs between loads. A class with `:`, `[`,
// `(`, `/` or `.` is a utility variant or an arbitrary value (`hover:…`,
// `w-[30px]`, `w-1/2`), often one that follows state.
const STABLE_ID = /^[a-zA-Z][a-zA-Z_-]*$/;
const PLAIN_CLASS = /^-?[a-zA-Z_][a-zA-Z_-]*$/;
const MAX_CLASSES = 2;
const CONTROL_ATTRIBUTES = ["data-testid", "name", "type"];

/**
 * A short, readable selector for one control, without its parents: its id, or
 * its tag with up to two plain classes, plus `data-testid`, `name` and `type`.
 * Not unique on the page; read with the control's role and name, it says which
 * control it was. It holds no text, so it needs no masking.
 */
export function controlSelector(element: Element): string {
  const tag = getElementTagName(element).toLowerCase() || "*";
  try {
    const id = safeGetAttribute(element, "id");
    if (id && STABLE_ID.test(id)) return `#${id}`;
    let selector =
      tag +
      Array.from(element.classList ?? [])
        .filter((name) => PLAIN_CLASS.test(name))
        .slice(0, MAX_CLASSES)
        .map((name) => `.${cssIdentifier(name)}`)
        .join("");
    for (const attribute of CONTROL_ATTRIBUTES) {
      const value = safeGetAttribute(element, attribute);
      if (value) selector += `[${attribute}="${cssStringValue(value)}"]`;
    }
    return selector;
  } catch {
    return tag;
  }
}

const sameTarget = (a: InteractionTarget, b: InteractionTarget): boolean =>
  a.selector === b.selector && a.role === b.role && a.name === b.name && a.path === b.path;

/**
 * What each input was on, as it happens. INP is reported long after its
 * interaction, often on another page, and by then the control may be gone
 * (a menu that closes) and the page changed (a link). So a capture listener on
 * the window, which runs before the app's handlers and which no
 * `stopPropagation` can hide, describes the control pressed and the page,
 * keyed by the input's time, and INP reads the entry at its own start time.
 */
export class InteractionLog {
  private entries: Array<{ time: number; epoch: number; target: InteractionTarget }> = [];
  // To skip describing again while the user types in one control.
  private last: { element: EventTarget | null; href: string } | null = null;
  private readonly view: () => { path: string };

  constructor(private readonly config: ConfigManager) {
    this.view = makeWebViewProvider(config);
  }

  start(): void {
    for (const type of INPUTS) _globalThis?.addEventListener?.(type, this.record, LISTENER_OPTIONS);
  }

  stop(): void {
    for (const type of INPUTS) _globalThis?.removeEventListener?.(type, this.record, LISTENER_OPTIONS);
    this.entries = [];
    this.last = null;
  }

  /**
   * What the input at `time` (an Event Timing start time) was on, and when it
   * happened as ms since the epoch. That is read from the clocks at the input:
   * they can drift apart before INP is reported (the page's clock stands still
   * while the machine sleeps).
   */
  at(time: number): { target: InteractionTarget; startedAt: number } | undefined {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const entry = this.entries[i]!;
      if (entry.time <= time + MATCH_MARGIN_MS) return { target: entry.target, startedAt: entry.epoch + (time - entry.time) };
    }
    return undefined;
  }

  private record = (event: Event): void => {
    try {
      const href = _globalThis?.location?.href ?? "";
      if (this.last && this.last.element === event.target && this.last.href === href) return;
      this.last = { element: event.target, href };

      const target = this.describe(event.target);
      const previous = this.entries[this.entries.length - 1];
      if (previous && sameTarget(previous.target, target)) return;
      this.entries.push({ time: event.timeStamp, epoch: epochMs(event.timeStamp), target });
      if (this.entries.length > MAX_ENTRIES) this.entries.shift();
    } catch (error) {
      handleError(error);
    }
  };

  // The control as DOM events describe it, masked by the same rules.
  private describe(node: EventTarget | null): InteractionTarget {
    const path = this.view().path;
    if (!node || (node as Node).nodeType !== 1) return { selector: "", role: "", name: "", path };
    const pressed = node as Element;
    const target = getActionableElement(pressed) ?? pressed;
    const masked = shouldMaskTarget(pressed, target, resolveWebPrivacy(this.config));
    const { role, accessibleName } = getAccessibilityInfo(target);
    return {
      selector: controlSelector(target),
      role,
      name: masked && accessibleName ? "*" : accessibleName,
      path,
    };
  }
}
