import { get, set } from 'idb-keyval';

// The device keeps a copy of the server state plus the read/unread operations it has
// not sent yet. Shapes mirror the Worker's /api/sync and /api/reads.

export interface Subscription {
  feedId: number;
  title: string;
  url: string;
  siteUrl: string | null;
  status: string;
  lastError: string | null;
}

export interface Entry {
  id: number;
  feedId: number;
  title: string;
  url: string | null;
  author: string | null;
  publishedAt: number | null;
  createdAt: number;
  content: string;
}

export interface ReadOp {
  device: string;
  n: number;
  entryId: number;
  read: boolean;
  t: number;
}

export interface SyncPage {
  head: number;
  cursor: number | null;
  subscriptions: (Subscription & { deleted: boolean })[];
  reads: { entryId: number; read: boolean }[];
  entries: Entry[];
}

export interface LocalState {
  device: string;
  nextN: number;
  rev: number;
  subscriptions: Record<number, Subscription>;
  entries: Record<number, Entry>;
  reads: Record<number, boolean>;
  pending: ReadOp[];
}

const DAY = 24 * 60 * 60 * 1000;
const RETENTION_MS = 90 * DAY;
/** Unread entries older than this leave the unread list (as Feedly does after 31 days). */
export const AUTO_READ_MS = 31 * DAY;
const STORAGE_KEY = 'kawaraban.state';

export const emptyState = (device: string): LocalState => ({
  device,
  nextN: 0,
  rev: 0,
  subscriptions: {},
  entries: {},
  reads: {},
  pending: [],
});

export async function loadState(): Promise<LocalState> {
  return (await get<LocalState>(STORAGE_KEY)) ?? emptyState(crypto.randomUUID());
}

export async function saveState(state: LocalState): Promise<void> {
  await set(STORAGE_KEY, state);
}

export const isUnread = (state: LocalState, entry: Entry, now: number): boolean =>
  !state.reads[entry.id] && now - entry.createdAt < AUTO_READ_MS;

/** Records read/unread changes as operations and shows them immediately. Unchanged entries make no operation. */
export function recordReads(state: LocalState, changes: { entryId: number; read: boolean }[], now: number): LocalState {
  const effective = changes.filter((change) => Boolean(state.reads[change.entryId]) !== change.read);
  if (effective.length === 0) return state;
  const ops = effective.map((change, i) => ({ device: state.device, n: state.nextN + i, ...change, t: now }));
  return {
    ...state,
    nextN: state.nextN + ops.length,
    reads: { ...state.reads, ...Object.fromEntries(effective.map((change) => [change.entryId, change.read])) },
    pending: [...state.pending, ...ops],
  };
}

/**
 * Applies a completed pull (all pages of one /api/sync run) after `sent` operations were
 * accepted. Operations recorded during the sync stay pending and keep their entries'
 * optimistic state; unsubscribed feeds disappear with their entries.
 */
export function applySync(state: LocalState, pages: SyncPage[], sent: ReadOp[], now: number): LocalState {
  const sentIds = new Set(sent.map((op) => `${op.device}:${op.n}`));
  const pending = state.pending.filter((op) => !sentIds.has(`${op.device}:${op.n}`));
  const pendingEntries = new Set(pending.map((op) => op.entryId));
  const subscriptions = { ...state.subscriptions };
  const removedFeeds = new Set<number>();
  for (const { deleted, ...subscription } of pages[0]?.subscriptions ?? []) {
    if (deleted) {
      delete subscriptions[subscription.feedId];
      removedFeeds.add(subscription.feedId);
    } else {
      subscriptions[subscription.feedId] = subscription;
    }
  }
  const entries: Record<number, Entry> = {};
  for (const entry of [...Object.values(state.entries), ...pages.flatMap((page) => page.entries)]) {
    if (!removedFeeds.has(entry.feedId) && now - entry.createdAt < RETENTION_MS) entries[entry.id] = entry;
  }
  const reads = { ...state.reads };
  for (const { entryId, read } of pages[0]?.reads ?? []) {
    if (!pendingEntries.has(entryId)) reads[entryId] = read;
  }
  return { ...state, rev: pages[0]?.head ?? state.rev, subscriptions, entries, reads, pending };
}
