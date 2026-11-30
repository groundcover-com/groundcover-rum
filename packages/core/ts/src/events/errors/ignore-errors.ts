import { handleError } from "../../common/error-handler";

/** An exception as `options.errors.ignore` sees it. */
export interface IgnoreErrorInput {
  /** Its type, as sent in `error_type`. */
  type: string;
  /** Its message as thrown, before masking. */
  message: string;
  /** Its message as sent in `error_message`, after masking. */
  sentMessage?: string;
}

/**
 * Whether `options.errors.ignore` leaves this exception out. A string pattern
 * matches a message that contains it (case-sensitive), a RegExp one it
 * matches. Each is tried against the message as thrown and as sent, each on its
 * own and as `"<type>: <message>"`: the raw message lets a pattern name what
 * masking replaces, the sent one lets a message copied from groundcover match.
 *
 * Never throws. A pattern that fails is skipped and the others still apply, so
 * a bad pattern costs at most the events it was meant to leave out.
 */
export function isIgnoredError(
  error: IgnoreErrorInput,
  patterns: ReadonlyArray<string | RegExp> | undefined
): boolean {
  if (!patterns?.length) return false;
  let texts: string[];
  try {
    texts = candidateTexts(error);
  } catch (failure) {
    handleError(failure);
    return false;
  }
  return patterns.some((pattern) => {
    try {
      return texts.some((text) => matches(pattern, text));
    } catch (failure) {
      handleError(failure);
      return false;
    }
  });
}

function candidateTexts(error: IgnoreErrorInput): string[] {
  const texts = new Set<string>();
  for (const message of [error.message, error.sentMessage]) {
    if (typeof message !== "string") continue;
    texts.add(message);
    texts.add(`${error.type}: ${message}`);
  }
  return [...texts];
}

function matches(pattern: string | RegExp, text: string): boolean {
  // An empty string is in every message; config drops it, and it is skipped
  // here too in case the check runs on options that skipped the config.
  if (typeof pattern === "string") return pattern !== "" && text.includes(pattern);
  if (pattern instanceof RegExp) return testFromStart(pattern, text);
  return false;
}

// A /g or /y RegExp keeps state between test() calls: each starts where the
// last match ended (lastIndex), so the same message would match only every
// other time. The app may use the same object itself, so the SDK never moves
// its lastIndex: such a pattern is tested through a private copy, made once,
// whose lastIndex is reset before every test. Other RegExps carry no state.
const statelessCopies = new WeakMap<RegExp, RegExp>();

function testFromStart(pattern: RegExp, text: string): boolean {
  if (!pattern.global && !pattern.sticky) return pattern.test(text);
  let copy = statelessCopies.get(pattern);
  if (!copy) {
    copy = new RegExp(pattern.source, pattern.flags);
    statelessCopies.set(pattern, copy);
  }
  copy.lastIndex = 0;
  return copy.test(text);
}
