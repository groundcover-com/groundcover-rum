import type { SessionAttributes } from "@groundcover/rum-core/events/types";
import type { LocationAttributes } from "../config/types";
import { getLocalStoragePlatform } from "../platform/web-platform";

// What the next page load needs to report a page that died: one snapshot per
// live page, in localStorage so any later page of the app on this origin can
// read it. Keys are scoped by app id, so two apps on one origin never read
// each other's.
//
// It holds as little as the report needs: the batch envelope with the user's
// id only (no name or email), the page's view as the SDK already sends it
// (redacted), and the last action as the DOM listener already sends it.

/** A snapshot this old is deleted unsent: nobody is looking for that crash any more. */
export const MAX_SNAPSHOT_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
const KEY_PREFIX = "gc_rum_page:";
const VERSION = 1;

export interface PageSnapshot {
  v: typeof VERSION;
  pageId: string;
  /** The page's batch envelope as it would send it, with `user` cut to its id. */
  session: SessionAttributes;
  /** The page's view, as its events carry it. */
  view?: LocationAttributes;
  /** The last thing the user did on the page. */
  lastAction?: { type: string; target: string };
  /** When the page started and when it was last recorded, ms since the epoch. */
  startedAt: number;
  lastSeenAt: number;
  /** Whether the page was visible when last recorded. */
  visible: boolean;
}

/** The envelope with only what identifies the user: their id. */
export function envelopeForSnapshot(session: SessionAttributes): SessionAttributes {
  const user = session.user as { id?: unknown } | undefined;
  const id = user && (typeof user.id === "string" || typeof user.id === "number") ? user.id : undefined;
  return { ...session, user: id !== undefined ? { id } : {} };
}

export class PageSnapshotStore {
  private readonly prefix: string;

  constructor(appId: string, private readonly storage: Storage | null = getLocalStoragePlatform()) {
    this.prefix = `${KEY_PREFIX}${appId}:`;
  }

  write(snapshot: PageSnapshot): void {
    try {
      this.storage?.setItem(this.prefix + snapshot.pageId, JSON.stringify(snapshot));
    } catch {
      // Full or blocked: this page goes unrecorded, nothing else breaks.
    }
  }

  read(pageId: string): PageSnapshot | null {
    const snapshot = parse(this.raw(pageId), pageId);
    return snapshot === OTHER_VERSION ? null : snapshot;
  }

  remove(pageId: string): void {
    try {
      this.storage?.removeItem(this.prefix + pageId);
    } catch {
      // Blocked: the snapshot ages out after 7 days.
    }
  }

  /**
   * Every snapshot of this app. One that can't be read is deleted; one in a
   * newer format is left to the SDK version that wrote it, which may be
   * running in another tab.
   */
  list(): PageSnapshot[] {
    const snapshots: PageSnapshot[] = [];
    for (const key of this.keys()) {
      const pageId = key.slice(this.prefix.length);
      const snapshot = parse(this.raw(pageId), pageId);
      if (snapshot === OTHER_VERSION) continue;
      if (snapshot) snapshots.push(snapshot);
      else this.remove(pageId);
    }
    return snapshots;
  }

  /** Deletes every snapshot of this app: the user was cleared. */
  removeAll(): void {
    for (const key of this.keys()) this.remove(key.slice(this.prefix.length));
  }

  private raw(pageId: string): string | null {
    try {
      return this.storage?.getItem(this.prefix + pageId) ?? null;
    } catch {
      return null;
    }
  }

  private keys(): string[] {
    const keys: string[] = [];
    try {
      const storage = this.storage;
      if (!storage) return keys;
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (key?.startsWith(this.prefix)) keys.push(key);
      }
    } catch {
      // Blocked mid-scan: what was read so far.
    }
    return keys;
  }
}

const OTHER_VERSION = "other-version";

function parse(raw: string | null, pageId: string): PageSnapshot | typeof OTHER_VERSION | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<PageSnapshot> | null;
    if (!value || typeof value !== "object") return null;
    // A newer SDK's format is that SDK's to read; an older one's, nobody's.
    if (value.v !== VERSION) return typeof value.v === "number" && value.v > VERSION ? OTHER_VERSION : null;
    if (value.pageId !== pageId) return null;
    if (typeof value.startedAt !== "number" || typeof value.lastSeenAt !== "number") return null;
    if (!value.session || typeof value.session.session_id !== "string" || !value.session.session_id) return null;
    return value as PageSnapshot;
  } catch {
    return null;
  }
}
