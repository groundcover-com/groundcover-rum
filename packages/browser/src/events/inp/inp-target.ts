import type { ConfigManager } from "@groundcover/rum-core/config/config-manager";
import { handleError } from "@groundcover/rum-core/common/error-handler";
import { getAccessibilityInfo, getActionableElement, shouldMaskTarget } from "@/common/accessibility";
import { elementSelector, STRUCTURAL_ATTRIBUTES } from "@/common/element-selector";
import { makeWebViewProvider } from "@/platform/web-platform";
import { resolveWebPrivacy } from "@/privacy/web-privacy";

/** What the slowest interaction was on: the control and the page. */
export interface InpTarget {
  selector: string;
  role: string;
  name: string;
  path: string;
}

/**
 * web-vitals' `generateTarget` hook. web-vitals calls it right after the
 * interaction's handlers ran, while the element is still on the page and the
 * page is still the one it ran on; INP itself is reported much later, often on
 * another page. So the hook describes both now: the control the user pressed
 * (as DOM events describe it, masked by the same rules, with a selector that
 * leaves out generated ids and classes) and the page's path. They travel to the
 * report as one JSON string, the only thing the hook can return.
 */
export function describeInpTarget(config: ConfigManager): (node: Node | null) => string | undefined {
  const view = makeWebViewProvider(config);
  return (node) => {
    try {
      if (!node || node.nodeType !== 1) return undefined;
      const pressed = node as Element;
      const target = getActionableElement(pressed) ?? pressed;
      const masked = shouldMaskTarget(pressed, target, resolveWebPrivacy(config));
      const { role, accessibleName } = getAccessibilityInfo(target);
      const described: InpTarget = {
        selector: elementSelector(target, {
          stableOnly: true,
          ...(masked ? { priorityAttributes: STRUCTURAL_ATTRIBUTES } : {}),
        }),
        role,
        name: masked && accessibleName ? "*" : accessibleName,
        path: view().path,
      };
      return JSON.stringify(described);
    } catch (error) {
      handleError(error);
      return undefined;
    }
  };
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/**
 * The target back from INP's attribution. A plain selector when web-vitals
 * made its own: the element was gone, or the hook failed.
 */
export function parseInpTarget(value: string | undefined): InpTarget {
  if (value?.startsWith("{")) {
    try {
      const parsed = JSON.parse(value) as Partial<Record<keyof InpTarget, unknown>>;
      return {
        selector: text(parsed.selector),
        role: text(parsed.role),
        name: text(parsed.name),
        path: text(parsed.path),
      };
    } catch {
      // not ours: a selector that starts with "{" is no CSS, but keep it as one
    }
  }
  return { selector: value ?? "", role: "", name: "", path: "" };
}
