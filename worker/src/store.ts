import {
  backoffMs,
  conditionalGet,
  DEFAULT_INTERVAL_MIN,
  nextFetchAt,
  nextInterval,
  PARSE_ERROR_LIMIT,
  parseFeedBody,
  type ParsedItem,
} from './feeds';

const DAY = 24 * 60 * 60 * 1000;
export const RETENTION_MS = 90 * DAY;
// Statement that takes the next value of the global change counter, and the
// subquery that reads it back inside the same batch (D1 batches are transactions).
const BUMP = "UPDATE counters SET value = value + 1 WHERE name = 'seq'";
const SEQ = "(SELECT value FROM counters WHERE name = 'seq')";
const ALIVE_SUBSCRIPTION = 'EXISTS (SELECT 1 FROM subscriptions s WHERE s.feed_id = feeds.id AND s.deleted = 0)';

export interface FeedRow {
  id: number;
  url: string;
  title: string;
  site_url: string | null;
  etag: string | null;
  last_modified: string | null;
  next_fetch_at: number;
  interval_min: number;
  error_count: number;
  status: 'active' | 'gone' | 'error';
  last_error: string | null;
}

export async function feedByUrl(db: D1Database, url: string): Promise<FeedRow | null> {
  return db.prepare('SELECT * FROM feeds WHERE url = ?').bind(url).first<FeedRow>();
}

/** Inserts items not stored yet, oldest first, each with its own seq. Returns how many were new. */
export async function storeItems(db: D1Database, feedId: number, items: ParsedItem[], now: number): Promise<number> {
  const unique = [...new Map(items.map((item) => [item.guid, item])).values()];
  const known = new Set<string>();
  for (let i = 0; i < unique.length; i += 50) {
    const chunk = unique.slice(i, i + 50);
    const rows = await db
      .prepare(`SELECT guid FROM entries WHERE feed_id = ? AND guid IN (${chunk.map(() => '?').join(',')})`)
      .bind(feedId, ...chunk.map((item) => item.guid))
      .all<{ guid: string }>();
    for (const row of rows.results) known.add(row.guid);
  }
  const fresh = unique.filter((item) => !known.has(item.guid)).reverse();
  const insert = db.prepare(
    `INSERT OR IGNORE INTO entries (feed_id, guid, title, url, author, published_at, content, created_at, seq)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${SEQ})`,
  );
  const bump = db.prepare(BUMP);
  for (let i = 0; i < fresh.length; i += 50) {
    await db.batch(
      fresh
        .slice(i, i + 50)
        .flatMap((item) => [
          bump,
          insert.bind(feedId, item.guid, item.title, item.url, item.author, item.publishedAt, item.content, now),
        ]),
    );
  }
  return fresh.length;
}

/**
 * Takes the right to fetch a feed: moves next_fetch_at forward only when it is due,
 * the feed is active and someone still subscribes. A duplicate or late queue message
 * finds nothing to update and must not fetch.
 */
export async function claimFeed(
  db: D1Database,
  feedId: number,
  now: number,
  leaseUntil: number,
): Promise<FeedRow | null> {
  return db
    .prepare(
      `UPDATE feeds SET next_fetch_at = ?
       WHERE id = ? AND status = 'active' AND next_fetch_at <= ? AND ${ALIVE_SUBSCRIPTION}
       RETURNING *`,
    )
    .bind(leaseUntil, feedId, now)
    .first<FeedRow>();
}

/**
 * Statements that make subscribers resync a subscription row (feed title or status changed),
 * without resending the feed's entries.
 */
function touchSubscribers(db: D1Database, feedId: number): D1PreparedStatement[] {
  return [
    db.prepare(BUMP),
    db.prepare(`UPDATE subscriptions SET seq = ${SEQ} WHERE feed_id = ? AND deleted = 0`).bind(feedId),
  ];
}

/** Conditional GET of a claimed feed and the schedule update that follows it. */
export async function refreshFeed(db: D1Database, feed: FeedRow, now: number): Promise<void> {
  const result = await conditionalGet(feed.url, { etag: feed.etag, lastModified: feed.last_modified }, now);
  const failure = async (message: string, parseError: boolean) => {
    const errors = feed.error_count + 1;
    const stop = parseError && errors >= PARSE_ERROR_LIMIT;
    await db.batch([
      db
        .prepare('UPDATE feeds SET error_count = ?, last_error = ?, status = ?, next_fetch_at = ? WHERE id = ?')
        .bind(errors, message, stop ? 'error' : 'active', now + backoffMs(errors), feed.id),
      ...(stop ? touchSubscribers(db, feed.id) : []),
    ]);
  };
  switch (result.kind) {
    case 'ok': {
      const parsed = await parseFeedBody(result.body, result.url).catch(() => null);
      if (!parsed) return failure('the response is not a feed', true);
      const added = await storeItems(db, feed.id, parsed.items, now);
      const interval = nextInterval(feed.interval_min, added > 0);
      await db.batch([
        db
          .prepare(
            `UPDATE feeds SET title = ?, site_url = ?, etag = ?, last_modified = ?, interval_min = ?,
               next_fetch_at = ?, error_count = 0, last_error = NULL, last_fetched_at = ? WHERE id = ?`,
          )
          .bind(
            parsed.title,
            parsed.siteUrl,
            result.validators.etag,
            result.validators.lastModified,
            interval,
            nextFetchAt(now, interval, { maxAgeS: result.maxAgeS, ttlMin: parsed.ttlMin }),
            now,
            feed.id,
          ),
        ...(parsed.title !== feed.title ? touchSubscribers(db, feed.id) : []),
      ]);
      if (result.movedTo) {
        // A permanent redirect updates the stored URL unless another feed already has it.
        await db
          .prepare('UPDATE feeds SET url = ?1 WHERE id = ?2 AND NOT EXISTS (SELECT 1 FROM feeds WHERE url = ?1)')
          .bind(result.movedTo, feed.id)
          .run();
      }
      return;
    }
    case 'not_modified': {
      const interval = nextInterval(feed.interval_min, false);
      await db
        .prepare(
          `UPDATE feeds SET etag = ?, last_modified = ?, interval_min = ?, next_fetch_at = ?,
             error_count = 0, last_error = NULL, last_fetched_at = ? WHERE id = ?`,
        )
        .bind(
          result.validators.etag,
          result.validators.lastModified,
          interval,
          nextFetchAt(now, interval, { maxAgeS: result.maxAgeS }),
          now,
          feed.id,
        )
        .run();
      return;
    }
    case 'retry_later': {
      const wait = result.retryAfterMs ?? backoffMs(feed.error_count + 1);
      await db
        .prepare('UPDATE feeds SET last_error = ?, next_fetch_at = ? WHERE id = ?')
        .bind(`HTTP ${result.status}`, nextFetchAt(now, feed.interval_min, { retryAfterMs: wait }), feed.id)
        .run();
      return;
    }
    case 'gone':
      await db.batch([
        db.prepare("UPDATE feeds SET status = 'gone', last_error = 'HTTP 410' WHERE id = ?").bind(feed.id),
        ...touchSubscribers(db, feed.id),
      ]);
      return;
    case 'error':
      return failure(result.message, false);
  }
}

/** Creates a feed from an already fetched and parsed first response. */
export async function insertFeed(
  db: D1Database,
  url: string,
  first: {
    title: string;
    siteUrl: string | null;
    etag: string | null;
    lastModified: string | null;
    ttlMin: number | null;
    maxAgeS: number | null;
  },
  now: number,
): Promise<FeedRow> {
  const row = await db
    .prepare(
      `INSERT INTO feeds (url, title, site_url, etag, last_modified, next_fetch_at, interval_min, last_fetched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (url) DO UPDATE SET url = excluded.url
       RETURNING *`,
    )
    .bind(
      url,
      first.title,
      first.siteUrl,
      first.etag,
      first.lastModified,
      nextFetchAt(now, DEFAULT_INTERVAL_MIN, { maxAgeS: first.maxAgeS, ttlMin: first.ttlMin }),
      DEFAULT_INTERVAL_MIN,
      now,
    )
    .first<FeedRow>();
  if (!row) throw new Error('feed insert returned no row');
  return row;
}

/** Subscribes (or resubscribes) a user. Returns false when the subscription was already alive. */
export async function subscribe(db: D1Database, sub: string, feedId: number): Promise<boolean> {
  const existing = await db
    .prepare('SELECT deleted FROM subscriptions WHERE user_sub = ? AND feed_id = ?')
    .bind(sub, feedId)
    .first<{ deleted: number }>();
  if (existing?.deleted === 0) return false;
  await db.batch([
    db.prepare(BUMP),
    db
      .prepare(
        `INSERT INTO subscriptions (user_sub, feed_id, deleted, seq, subscribed_seq) VALUES (?, ?, 0, ${SEQ}, ${SEQ})
         ON CONFLICT (user_sub, feed_id) DO UPDATE SET deleted = 0, seq = excluded.seq, subscribed_seq = excluded.seq`,
      )
      .bind(sub, feedId),
    // Subscribing again is the manual restart of a stopped feed.
    db
      .prepare(
        "UPDATE feeds SET status = 'active', error_count = 0, next_fetch_at = 0 WHERE id = ? AND status != 'active'",
      )
      .bind(feedId),
  ]);
  return true;
}

export async function unsubscribe(db: D1Database, sub: string, feedId: number): Promise<boolean> {
  const [, result] = await db.batch([
    db.prepare(BUMP),
    db
      .prepare(`UPDATE subscriptions SET deleted = 1, seq = ${SEQ} WHERE user_sub = ? AND feed_id = ? AND deleted = 0`)
      .bind(sub, feedId),
  ]);
  return (result?.meta.changes ?? 0) > 0;
}

export interface ReadOp {
  device: string;
  n: number;
  entryId: number;
  read: boolean;
  t: number;
}

/**
 * Applies read/unread operations as a last-writer-wins register per (user, entry):
 * the op with the largest (t, device, n) wins, so replays and late arrivals are harmless.
 * Ops on entries of feeds the user no longer subscribes to are dropped.
 */
export async function applyReads(db: D1Database, sub: string, ops: ReadOp[]) {
  const entryIds = [...new Set(ops.map((op) => op.entryId))];
  const alive = new Set<number>();
  for (let i = 0; i < entryIds.length; i += 50) {
    const chunk = entryIds.slice(i, i + 50);
    const rows = await db
      .prepare(
        `SELECT e.id FROM entries e JOIN subscriptions s ON s.feed_id = e.feed_id
         WHERE s.user_sub = ? AND s.deleted = 0 AND e.id IN (${chunk.map(() => '?').join(',')})`,
      )
      .bind(sub, ...chunk)
      .all<{ id: number }>();
    for (const row of rows.results) alive.add(row.id);
  }
  const applied = ops.filter((op) => alive.has(op.entryId));
  const dropped = ops.filter((op) => !alive.has(op.entryId));
  const bump = db.prepare(BUMP);
  // The EXISTS guard repeats the subscription check inside the transaction.
  const upsert = db.prepare(
    `INSERT INTO reads (user_sub, entry_id, read, t, device, n, seq)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ${SEQ}
     WHERE EXISTS (SELECT 1 FROM entries e JOIN subscriptions s ON s.feed_id = e.feed_id
                   WHERE e.id = ?2 AND s.user_sub = ?1 AND s.deleted = 0)
     ON CONFLICT (user_sub, entry_id) DO UPDATE SET
       read = excluded.read, t = excluded.t, device = excluded.device, n = excluded.n, seq = excluded.seq
     WHERE (excluded.t, excluded.device, excluded.n) > (reads.t, reads.device, reads.n)`,
  );
  for (let i = 0; i < applied.length; i += 50) {
    await db.batch(
      applied
        .slice(i, i + 50)
        .flatMap((op) => [bump, upsert.bind(sub, op.entryId, op.read ? 1 : 0, op.t, op.device, op.n)]),
    );
  }
  return { applied, dropped };
}

export interface SyncPage {
  head: number;
  cursor: number | null;
  subscriptions: {
    feedId: number;
    deleted: boolean;
    title: string;
    url: string;
    siteUrl: string | null;
    status: string;
    lastError: string | null;
  }[];
  reads: { entryId: number; read: boolean }[];
  entries: {
    id: number;
    feedId: number;
    title: string;
    url: string | null;
    author: string | null;
    publishedAt: number | null;
    createdAt: number;
    content: string;
  }[];
}

export const SYNC_PAGE_SIZE = 50;

/**
 * Changes after `since`. The first page (no cursor) is one D1 batch, so it is a consistent
 * snapshot at `head`; later pages continue the entries after `cursor`, bounded by that head.
 * Entries and read states of a feed (re)subscribed after `since` are returned whole.
 */
export async function syncPage(
  db: D1Database,
  sub: string,
  since: number,
  page: { head: number; cursor: number } | null,
): Promise<SyncPage> {
  const entriesQuery = db
    .prepare(
      `SELECT e.id, e.feed_id, e.title, e.url, e.author, e.published_at, e.created_at, e.content, e.seq
       FROM entries e JOIN subscriptions s ON s.feed_id = e.feed_id AND s.user_sub = ?1 AND s.deleted = 0
       WHERE (e.seq > ?2 OR s.subscribed_seq > ?2) AND e.seq > ?3 AND e.seq <= ?4
       ORDER BY e.seq LIMIT ${SYNC_PAGE_SIZE + 1}`,
    )
    .bind(sub, since, page?.cursor ?? 0, page?.head ?? Number.MAX_SAFE_INTEGER);
  type EntryRow = {
    id: number;
    feed_id: number;
    title: string;
    url: string | null;
    author: string | null;
    published_at: number | null;
    created_at: number;
    content: string;
    seq: number;
  };
  let head: number;
  let entryRows: EntryRow[];
  let subscriptions: SyncPage['subscriptions'] = [];
  let reads: SyncPage['reads'] = [];
  if (page) {
    head = page.head;
    entryRows = (await entriesQuery.all<EntryRow>()).results;
  } else {
    const [headRows, subRows, readRows, entryResult] = await db.batch([
      db.prepare(`SELECT value FROM counters WHERE name = 'seq'`),
      db
        .prepare(
          `SELECT s.feed_id, s.deleted, f.title, f.url, f.site_url, f.status, f.last_error
           FROM subscriptions s JOIN feeds f ON f.id = s.feed_id
           WHERE s.user_sub = ? AND s.seq > ?`,
        )
        .bind(sub, since),
      db
        .prepare(
          `SELECT r.entry_id, r.read FROM reads r
           JOIN entries e ON e.id = r.entry_id
           JOIN subscriptions s ON s.feed_id = e.feed_id AND s.user_sub = r.user_sub AND s.deleted = 0
           WHERE r.user_sub = ?1 AND (r.seq > ?2 OR s.subscribed_seq > ?2)`,
        )
        .bind(sub, since),
      entriesQuery,
    ]);
    head = (headRows?.results[0] as { value: number } | undefined)?.value ?? 0;
    entryRows = (entryResult?.results ?? []) as EntryRow[];
    subscriptions = (
      (subRows?.results ?? []) as {
        feed_id: number;
        deleted: number;
        title: string;
        url: string;
        site_url: string | null;
        status: string;
        last_error: string | null;
      }[]
    ).map((row) => ({
      feedId: row.feed_id,
      deleted: row.deleted === 1,
      title: row.title,
      url: row.url,
      siteUrl: row.site_url,
      status: row.status,
      lastError: row.last_error,
    }));
    reads = ((readRows?.results ?? []) as { entry_id: number; read: number }[]).map((row) => ({
      entryId: row.entry_id,
      read: row.read === 1,
    }));
  }
  const more = entryRows.length > SYNC_PAGE_SIZE;
  const pageRows = entryRows.slice(0, SYNC_PAGE_SIZE);
  return {
    head,
    cursor: more ? (pageRows.at(-1)?.seq ?? null) : null,
    subscriptions,
    reads,
    entries: pageRows.map((row) => ({
      id: row.id,
      feedId: row.feed_id,
      title: row.title,
      url: row.url,
      author: row.author,
      publishedAt: row.published_at,
      createdAt: row.created_at,
      content: row.content,
    })),
  };
}

export async function enqueueDueFeeds(db: D1Database, queue: Queue<{ feedId: number }>, now: number): Promise<number> {
  const due = await db
    .prepare(
      `SELECT id FROM feeds WHERE status = 'active' AND next_fetch_at <= ? AND ${ALIVE_SUBSCRIPTION}
       ORDER BY next_fetch_at LIMIT 100`,
    )
    .bind(now)
    .all<{ id: number }>();
  if (due.results.length > 0) await queue.sendBatch(due.results.map((row) => ({ body: { feedId: row.id } })));
  return due.results.length;
}

/** Drops entries older than the retention period (their read states cascade). */
export async function pruneEntries(db: D1Database, now: number): Promise<void> {
  await db
    .prepare('DELETE FROM entries WHERE id IN (SELECT id FROM entries WHERE created_at < ? LIMIT 1000)')
    .bind(now - RETENTION_MS)
    .run();
}
