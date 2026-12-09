import { webStorage } from "../platform/web-platform";

// What the page recorder and the crash reporter share: the names they meet
// under, and the browser checks both make before they start.
//
// Liveness comes from Web Locks. Each live page holds an exclusive lock named
// after its page id, and the browser releases it when the page goes: closed,
// crashed or killed. A hung page still holds it. Only the page itself ever
// asks for that lock, so a held one always means a running page: the reporter
// reads which are held and never takes one.
//
// The one rule both sides keep: a page's snapshot exists only while the page
// holds its lock. The recorder takes the lock before it writes a snapshot, and
// deletes the snapshot before it lets the lock go. A snapshot whose lock
// nobody holds therefore belongs to a page that stopped without leaving.
//
// That alone doesn't make it a crash: a browser that quit, was killed or lost
// power leaves the same thing behind. Two more facts tell the reporter the
// browser kept running, and only then is the page reported:
//
// - The tab: each page notes its id in the tab's sessionStorage, which lives as
//   long as the tab. A page that finds a dead page's id there is loading in
//   that page's tab, and a reload there is what follows a crashed tab.
// - A sibling: a page of the app that was already recording when the dead page
//   was last seen, and still holds its lock.

export const pageLockName = (appId: string, pageId: string): string => `gc_rum_page:${appId}:${pageId}`;

/** Held by the one page sending a dead page's crash, so it's sent once. */
export const reportLockName = (appId: string, pageId: string): string => `gc_rum_page_report:${appId}:${pageId}`;

const tabKey = (appId: string): string => `gc_rum_tab_page:${appId}`;

/**
 * The page of this app the tab held last; null when there's none, or it can't
 * be read. Taken, not read: a page that doesn't record would otherwise leave
 * it for a later page of the tab, which could then take a browser that quit
 * two pages ago for a crash.
 */
export function takeTabPageId(appId: string): string | null {
  try {
    const storage = webStorage("sessionStorage");
    const pageId = storage?.getItem(tabKey(appId)) ?? null;
    if (pageId !== null) storage?.removeItem(tabKey(appId));
    return pageId;
  } catch {
    return null;
  }
}

export function markTabPage(appId: string, pageId: string): void {
  try {
    webStorage("sessionStorage")?.setItem(tabKey(appId), pageId);
  } catch {
    // Full or blocked: this page's crash is then proven by a sibling only.
  }
}

/** How this page was reached, as Navigation Timing names it. */
export function navigationType(): string | undefined {
  try {
    const [entry] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
    return entry?.type;
  } catch {
    return undefined;
  }
}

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
      webStorage("localStorage") !== null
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
