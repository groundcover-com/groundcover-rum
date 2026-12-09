import type { SessionAttributes } from "@groundcover/rum-core/events/types";
import { SafeStorage } from "@groundcover/rum-core/common/storage";
import type { LocationAttributes } from "../config/types";
import { webStorage } from "../platform/web-platform";

// What the next page load needs to report a page that crashed: one snapshot per
// live page, in localStorage so any later page of the app on this origin can
// read it. Keys are scoped by app id, so two apps on one origin never read
// each other's.
//
// It holds as little as the report needs: the batch envelope with the user's
// id only (no name or email), the page's view as the SDK already sends it
// (redacted), when it started recording and was last seen, and, once a later
// page has proven its crash, the proof. What the user did is in the session's
// events.

/** What shows that the browser kept running after the page stopped. */
export type CrashProof = "same-tab" | "sibling";

/** A snapshot this old is deleted unsent: nobody is looking for that crash any more. */
export const MAX_SNAPSHOT_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
const KEY_PREFIX = "gc_rum_page:";

export interface PageSnapshot {
  pageId: string;
  /** The page's batch envelope as it would send it, with `user` cut to its id. */
  session: SessionAttributes;
  /** The page's view, as its events carry it. */
  view?: LocationAttributes;
  /** When the page began recording, ms since the epoch. */
  startedAt?: number;
  /** When the page was last recorded, ms since the epoch. */
  lastSeenAt: number;
  /** Whether the page was visible when last recorded. */
  visible: boolean;
  /** Set by the page that proved the crash, so a later load can send it again. */
  proof?: CrashProof;
}

/** The envelope with only what identifies the user: their id. */
export function envelopeForSnapshot(session: SessionAttributes): SessionAttributes {
  const user = session.user as { id?: unknown } | undefined;
  const id = user && (typeof user.id === "string" || typeof user.id === "number") ? user.id : undefined;
  return { ...session, user: id !== undefined ? { id } : {} };
}

export class PageSnapshotStore {
  private readonly prefix: string;
  // Full or blocked: a write is dropped and a read finds nothing; nothing else breaks.
  private readonly safe: SafeStorage;

  constructor(appId: string, private readonly storage: Storage | null = webStorage("localStorage")) {
    this.prefix = `${KEY_PREFIX}${appId}:`;
    this.safe = new SafeStorage(storage);
  }

  write(snapshot: PageSnapshot): void {
    this.safe.setItem(this.prefix + snapshot.pageId, JSON.stringify(snapshot));
  }

  /** The page's snapshot; null when there's none, or it can't be read. */
  read(pageId: string): PageSnapshot | null {
    return parse(this.safe.getItem(this.prefix + pageId), pageId);
  }

  remove(pageId: string): void {
    this.safe.removeItem(this.prefix + pageId);
  }

  /** The page id of every snapshot of this app. */
  pageIds(): string[] {
    const ids: string[] = [];
    try {
      const storage = this.storage;
      if (!storage) return ids;
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (key?.startsWith(this.prefix)) ids.push(key.slice(this.prefix.length));
      }
    } catch {
      // Blocked mid-scan: what was read so far.
    }
    return ids;
  }
}

function parse(raw: string | null, pageId: string): PageSnapshot | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<PageSnapshot> | null;
    if (!value || typeof value !== "object") return null;
    if (value.pageId !== pageId) return null;
    if (typeof value.lastSeenAt !== "number") return null;
    if (!value.session || typeof value.session.session_id !== "string" || !value.session.session_id) return null;
    return value as PageSnapshot;
  } catch {
    return null;
  }
}
