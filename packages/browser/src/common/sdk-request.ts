// A fetch the SDK makes for itself, such as reading a script's text to find
// where a hang happened. The network listener passes these straight through:
// no network event, and no trace headers. The mark is a symbol on the `init`
// object, so the server never sees it. `Symbol.for`, so two copies of the SDK
// on one page recognize each other's reads.
const SDK_REQUEST = Symbol.for("groundcover.sdk-request");

/** `init`, marked as the SDK's own. */
export function sdkRequestInit<T extends RequestInit>(init: T): T {
  Object.defineProperty(init, SDK_REQUEST, { value: true, enumerable: true });
  return init;
}

/** Whether `init` was marked by `sdkRequestInit`. Never throws. */
export function isSdkRequestInit(init: unknown): boolean {
  try {
    return typeof init === "object" && init !== null && (init as Record<symbol, unknown>)[SDK_REQUEST] === true;
  } catch {
    return false;
  }
}
