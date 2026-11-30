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
 * Never throws: a pattern that fails leaves the exception in, so a bad pattern
 * costs at most an unwanted event, never a lost one.
 */
export function isIgnoredError(
  error: IgnoreErrorInput,
  patterns: ReadonlyArray<string | RegExp> | undefined
): boolean {
  if (!patterns?.length) return false;
  try {
    const texts = new Set<string>();
    for (const message of [error.message, error.sentMessage]) {
      if (typeof message !== "string") continue;
      texts.add(message);
      texts.add(`${error.type}: ${message}`);
    }
    return patterns.some((pattern) => {
      for (const text of texts) {
        if (matches(pattern, text)) return true;
      }
      return false;
    });
  } catch (error) {
    handleError(error);
    return false;
  }
}

function matches(pattern: string | RegExp, text: string): boolean {
  // An empty string is in every message; config drops it, and it is skipped
  // here too in case the check runs on options that skipped the config.
  if (typeof pattern === "string") return pattern !== "" && text.includes(pattern);
  if (pattern instanceof RegExp) {
    // A /g or /y RegExp starts each test() where its last match ended, so the
    // same message would match only every other time. Start from the beginning.
    if (pattern.global || pattern.sticky) pattern.lastIndex = 0;
    return pattern.test(text);
  }
  return false;
}
