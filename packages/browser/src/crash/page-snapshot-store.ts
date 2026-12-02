import type { SessionAttributes } from "@groundcover/rum-core/events/types";
import type { LocationAttributes } from "../config/types";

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

  constructor(appId: string, private readonly storage: Storage | null = localStorageOrNull()) {
    this.prefix = `${KEY_PREFIX}${appId}:`;
  }

  /** Whether snapshots can be kept at all. */
  get available(): boolean {
    return this.storage !== null;
  }

  write(snapshot: PageSnapshot): boolean {
    try {
      this.storage?.setItem(this.prefix + snapshot.pageId, JSON.stringify(snapshot));
      return !!this.storage;
    } catch {
      // Full or blocked: this page goes unrecorded, nothing else breaks.
      return false;
    }
  }

  read(pageId: string): PageSnapshot | null {
    try {
      return parse(this.storage?.getItem(this.prefix + pageId) ?? null, pageId);
    } catch {
      return null;
    }
  }

  remove(pageId: string): void {
    try {
      this.storage?.removeItem(this.prefix + pageId);
    } catch {
      // Blocked: the snapshot ages out after 7 days.
    }
  }

  /** Every snapshot of this app. One that can't be read is deleted. */
  list(): PageSnapshot[] {
    const snapshots: PageSnapshot[] = [];
    for (const key of this.keys()) {
      const pageId = key.slice(this.prefix.length);
      const snapshot = this.read(pageId);
      if (snapshot) snapshots.push(snapshot);
      else this.remove(pageId);
    }
    return snapshots;
  }

  /** Deletes every snapshot of this app: the user was cleared. */
  removeAll(): void {
    for (const key of this.keys()) this.remove(key.slice(this.prefix.length));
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

function parse(raw: string | null, pageId: string): PageSnapshot | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<PageSnapshot> | null;
    if (!value || typeof value !== "object" || value.v !== VERSION || value.pageId !== pageId) return null;
    if (typeof value.startedAt !== "number" || typeof value.lastSeenAt !== "number") return null;
    if (!value.session || typeof value.session.session_id !== "string" || !value.session.session_id) return null;
    return value as PageSnapshot;
  } catch {
    return null;
  }
}

function localStorageOrNull(): Storage | null {
  try {
    return typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : null;
  } catch {
    // A sandboxed frame or blocked storage throws on access.
    return null;
  }
}
