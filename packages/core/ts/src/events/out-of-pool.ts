import type { ConfigManager } from "../config/config-manager";
import { Transporter, type BatchSender } from "../transporter/transporter";
import { isUsableEvent } from "./events-pool";
import type { Batch, BaseEvent } from "./types";

// A fatal event found after the fact (a crash of an earlier page, or of an
// earlier run of the app) is sent on its own, outside the EventsPool: under the
// dead session's envelope, never the current one's, and only forgotten once
// the collector has it. The browser's PageCrash reporter and React Native's
// crash drain both send this way.

type Hooks<TEvent> = {
  beforeSend?(event: TEvent): boolean;
  enrichEvent?(event: TEvent): TEvent;
};

/**
 * The host's `beforeSend` and `enrichEvent`, for an event the pool doesn't
 * see. Returns the event to send, or null when the host dropped it.
 *
 * A `beforeSend` that returns false drops it, and so does one that throws: the
 * pool makes the same call, and nobody can know whether the host wanted it.
 * One that returns nothing keeps it.
 *
 * `enrichEvent` gets a JSON copy, and a throwing hook or an unusable result
 * (see isUsableEvent) leaves the event as built, where the pool would drop it:
 * a crash is worth more than what the hook would have added, and a hook that
 * edits the copy and then throws leaves no trace. `onError` must not throw.
 */
export function applyHooksOutsidePool<TEvent extends BaseEvent>(
  event: TEvent,
  options: Hooks<TEvent> | undefined,
  onError: (error: unknown) => void
): TEvent | null {
  try {
    if (!(options?.beforeSend?.(event) ?? true)) return null;
  } catch (error) {
    onError(error);
    return null;
  }
  const enrichEvent = options?.enrichEvent;
  if (!enrichEvent) return event;
  try {
    const copy = JSON.parse(JSON.stringify(event)) as TEvent;
    const enriched = enrichEvent(copy) ?? copy;
    return isUsableEvent(enriched) ? enriched : event;
  } catch (error) {
    onError(error);
    return event;
  }
}

/**
 * Sends one batch and resolves whether the collector accepted it: a 2xx.
 * False when nothing was sent (no config, no API key), on a network error, on
 * any other status, and after `deadlineMs`, which bounds a sender that has no
 * timeout of its own. The transporter is fire-and-forget and counts any answer
 * as sent, so the sender is watched here instead.
 */
export async function sendConfirmed<TType extends string>(args: {
  config: ConfigManager;
  sendBatch: BatchSender;
  batch: Batch<TType>;
  lifecycle?: boolean;
  deadlineMs: number;
}): Promise<boolean> {
  let outcome = null as Promise<boolean> | null;
  const transporter = new Transporter({
    config: args.config,
    sendBatch: (endpoint, request, options) => {
      const sent = options ? args.sendBatch(endpoint, request, options) : args.sendBatch(endpoint, request);
      outcome = sent.then(
        (response) => (response as { ok?: unknown } | null | undefined)?.ok === true,
        () => false
      );
      return sent;
    },
  });
  await transporter.send(args.batch, { lifecycle: args.lifecycle });
  if (!outcome) return false;

  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      outcome,
      new Promise<boolean>((resolve) => {
        deadline = setTimeout(() => resolve(false), args.deadlineMs);
      }),
    ]);
  } finally {
    // Cleared the moment delivery wins: a drain sends one report after another.
    if (deadline) clearTimeout(deadline);
  }
}
