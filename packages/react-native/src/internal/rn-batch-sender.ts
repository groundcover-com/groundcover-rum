import type { BatchSender } from "@groundcover/rum-core";

// How a batch reaches the wire on React Native. RN's fetch (whatwg-fetch over XHR) has no
// default timeout, so a stalled connection — a backgrounded socket, a flaky network — would
// hang forever and let in-flight sends pile up unbounded; an AbortController bounds it. And
// RN's fetch sends a Uint8Array body as raw bytes at runtime, but its RequestInit body type
// omits ArrayBufferView, so the body is cast at this one boundary.
//
// One definition, two callers: the live pool (RNSessionManager) sends fire-and-forget, and
// the crash drain, which reads the outcome through core's sendConfirmed for its at-least-once
// ack.

/** Upper bound on a single batch POST before it is aborted. */
export const RN_SEND_TIMEOUT_MS = 30_000;

/** Builds the RN {@link BatchSender}. */
export function createRnBatchSender(): BatchSender {
  return (endpoint, request) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RN_SEND_TIMEOUT_MS);
    try {
      const response = fetch(endpoint, {
        method: request.method,
        headers: request.headers,
        body: request.body as unknown as string,
        signal: controller.signal,
      }).finally(() => clearTimeout(timer));
      return response;
    } catch (error) {
      // `fetch` threw synchronously (e.g. a host with no global fetch): clear the timer and
      // surface it as a rejection so the transporter's .catch handles it uniformly — never a
      // sync throw or a leaked timer.
      clearTimeout(timer);
      return Promise.reject(error);
    }
  };
}
