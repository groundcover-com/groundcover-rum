import { SafeStorage } from "@groundcover/rum-core/common/storage";
import { getLocalStoragePlatform, getSessionStoragePlatform } from "../platform/web-platform";

// What the page recorder and the crash reporter share: the names they meet
// under, and the browser checks both make before they start.
//
// Liveness comes from Web Locks. Each live page holds an exclusive lock named
// after its page id, and the browser releases it when the page goes: closed,
// crashed or killed. A hung page still holds it. So a later page that can take
// a page's lock knows that page isn't running, and while it holds the lock the
// page can't come back to take it either.
//
// The one rule both sides keep: a page's snapshot exists only while the page
// holds its lock. The recorder takes the lock before it writes a snapshot, and
// deletes the snapshot before it lets the lock go. A snapshot whose lock the
// reporter can take therefore belongs to a page that died without leaving.

export const pageLockName = (appId: string, pageId: string): string => `gc_rum_page:${appId}:${pageId}`;

/** sessionStorage: the id of the page this tab showed last, so the next one knows it was the same tab. */
export const tabPageKey = (appId: string): string => `gc_rum_tab_page:${appId}`;

export function webLocks(): LockManager | null {
  try {
    const locks = globalThis.navigator?.locks;
    return locks && typeof locks.request === "function" ? locks : null;
  } catch {
    return null;
  }
}

/**
 * The top frame of a page with Web Locks and localStorage. A frame doesn't
 * record or report: the page around it does, and the frame's own reload or
 * removal isn't a crash.
 */
export function canTrackPageLife(): boolean {
  try {
    return (
      typeof window !== "undefined" &&
      typeof document !== "undefined" &&
      window.top === window &&
      webLocks() !== null &&
      getLocalStoragePlatform() !== null
    );
  } catch {
    // Reading `top` or localStorage can throw in sandboxed embeddings.
    return false;
  }
}

/**
 * Runs `callback` once the page is shown: now, or when a prerendered page is
 * activated. A prerendered page nobody opens never runs it. Returns a cancel
 * function.
 */
export function whenActivated(callback: () => void): () => void {
  const doc = document as Document & { prerendering?: boolean };
  if (!doc.prerendering) {
    callback();
    return () => {};
  }
  const onActivated = () => {
    doc.removeEventListener("prerenderingchange", onActivated);
    callback();
  };
  doc.addEventListener("prerenderingchange", onActivated);
  return () => doc.removeEventListener("prerenderingchange", onActivated);
}

// Blocked: a crash in this tab is reported as found by a later visit.
const tabStorage = (): SafeStorage => new SafeStorage(getSessionStoragePlatform());

export function readTabPage(appId: string): string | null {
  return tabStorage().getItem(tabPageKey(appId));
}

export function writeTabPage(appId: string, pageId: string): void {
  tabStorage().setItem(tabPageKey(appId), pageId);
}
