import { generateOpml, parseOpml } from 'feedsmith';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { authenticate, HttpError } from './auth';
import type { Env, FetchMessage } from './env';
import { conditionalGet, discoverFeeds, MIN_INTERVAL_MIN, normalizeUrl, parseFeedBody, type Candidate } from './feeds';
import {
  applyReads,
  claimFeed,
  enqueueDueFeeds,
  feedByUrl,
  insertFeed,
  pruneEntries,
  refreshFeed,
  storeItems,
  subscribe,
  syncPage,
  unsubscribe,
  type FeedRow,
  type ReadOp,
} from './store';

const MINUTE = 60_000;
const MAX_OPS = 500;
const MAX_OPML_FEEDS = 300;
// Device clocks more than five minutes ahead are clamped to the receive time.
const MAX_CLOCK_SKEW_MS = 5 * MINUTE;

const app = new Hono<{ Bindings: Env; Variables: { sub: string } }>().basePath('/api');

app.use(
  '*',
  cors({
    // Capacitor WebViews (iOS, Android) and the Vite dev server; the web app itself is same-origin.
    origin: ['capacitor://localhost', 'https://localhost', 'http://localhost:5173'],
    allowHeaders: ['authorization', 'content-type'],
    allowMethods: ['GET', 'POST', 'DELETE'],
    maxAge: 600,
  }),
);
app.use('*', async (c, next) => {
  c.set('sub', await authenticate(c.req.raw, c.env));
  await next();
});
app.onError((error, c) => {
  if (error instanceof HttpError) {
    if (error.status === 401) c.header('www-authenticate', 'Bearer realm="kawaraban"');
    return c.json({ error: error.code, ...error.detail }, error.status);
  }
  console.error(error);
  return c.json({ error: 'internal_error' }, 500);
});

type SubscribeResult = { status: 'created' | 'exists'; feedId: number } | { status: 'choose'; candidates: Candidate[] };

/** Finds or creates the feed behind a URL (a feed or an HTML page advertising one), then subscribes. */
async function subscribeUrl(
  env: Env,
  sub: string,
  input: string,
  now: number,
  discover = true,
): Promise<SubscribeResult> {
  const url = normalizeUrl(input);
  if (!url) throw new HttpError(400, 'invalid_url');
  let feed: FeedRow | null = await feedByUrl(env.DB, url);
  if (!feed) {
    const response = await conditionalGet(url, { etag: null, lastModified: null }, now);
    if (response.kind !== 'ok') {
      throw new HttpError(422, 'fetch_failed', {
        detail: response.kind === 'error' ? response.message : response.kind,
      });
    }
    const parsed = await parseFeedBody(response.body, response.url).catch(() => null);
    if (!parsed) {
      const candidates = discover ? await discoverFeeds(response.body, response.url) : [];
      if (candidates.length === 0) throw new HttpError(422, 'not_a_feed');
      if (candidates.length > 1) return { status: 'choose', candidates };
      return subscribeUrl(env, sub, candidates[0]!.url, now, false);
    }
    const finalUrl = normalizeUrl(response.url) ?? url;
    feed = await feedByUrl(env.DB, finalUrl);
    if (!feed) {
      feed = await insertFeed(
        env.DB,
        finalUrl,
        {
          title: parsed.title,
          siteUrl: parsed.siteUrl,
          etag: response.validators.etag,
          lastModified: response.validators.lastModified,
          ttlMin: parsed.ttlMin,
          maxAgeS: response.maxAgeS,
        },
        now,
      );
      await storeItems(env.DB, feed.id, parsed.items, now);
    }
  }
  const created = await subscribe(env.DB, sub, feed.id);
  return { status: created ? 'created' : 'exists', feedId: feed.id };
}

app.post('/subscriptions', async (c) => {
  const body = await c.req.json<unknown>().catch(() => null);
  const url = body && typeof body === 'object' && 'url' in body && typeof body.url === 'string' ? body.url : null;
  if (!url) throw new HttpError(400, 'invalid_body');
  const result = await subscribeUrl(c.env, c.get('sub'), url, Date.now());
  return c.json(result, result.status === 'created' ? 201 : 200);
});

app.delete('/subscriptions/:feedId', async (c) => {
  const feedId = Number(c.req.param('feedId'));
  if (!Number.isSafeInteger(feedId)) throw new HttpError(400, 'invalid_feed_id');
  if (!(await unsubscribe(c.env.DB, c.get('sub'), feedId))) throw new HttpError(404, 'not_subscribed');
  return c.body(null, 204);
});

const nonNegativeInt = (value: string | undefined): number | null => {
  if (value === undefined) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : NaN;
};

app.get('/sync', async (c) => {
  const since = nonNegativeInt(c.req.query('since')) ?? 0;
  const head = nonNegativeInt(c.req.query('head'));
  const cursor = nonNegativeInt(c.req.query('cursor'));
  if (Number.isNaN(since) || Number.isNaN(head) || Number.isNaN(cursor) || (head === null) !== (cursor === null)) {
    throw new HttpError(400, 'invalid_query');
  }
  const page = head !== null && cursor !== null ? { head, cursor } : null;
  return c.json(await syncPage(c.env.DB, c.get('sub'), since, page));
});

function readOp(value: unknown, now: number): ReadOp | null {
  if (!value || typeof value !== 'object') return null;
  if (!('device' in value && 'n' in value && 'entryId' in value && 'read' in value && 't' in value)) return null;
  const { device, n, entryId, read, t } = value;
  if (typeof device !== 'string' || device.length === 0 || device.length > 64) return null;
  if (!Number.isSafeInteger(n) || !Number.isSafeInteger(entryId) || typeof read !== 'boolean') return null;
  if (typeof t !== 'number' || !Number.isFinite(t) || (n as number) < 0) return null;
  return { device, n: n as number, entryId: entryId as number, read, t: t > now + MAX_CLOCK_SKEW_MS ? now : t };
}

app.post('/reads', async (c) => {
  const now = Date.now();
  const body = await c.req.json<unknown>().catch(() => null);
  const raw = body && typeof body === 'object' && 'ops' in body && Array.isArray(body.ops) ? body.ops : null;
  if (!raw || raw.length > MAX_OPS) throw new HttpError(400, 'invalid_body');
  const ops = raw.map((value) => readOp(value, now));
  if (ops.some((op) => op === null)) throw new HttpError(400, 'invalid_op');
  const result = await applyReads(c.env.DB, c.get('sub'), ops as ReadOp[]);
  const id = (op: ReadOp) => ({ device: op.device, n: op.n });
  return c.json({ applied: result.applied.map(id), dropped: result.dropped.map(id) });
});

app.get('/opml', async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT f.url, f.title, f.site_url FROM subscriptions s JOIN feeds f ON f.id = s.feed_id
     WHERE s.user_sub = ? AND s.deleted = 0 ORDER BY f.title`,
  )
    .bind(c.get('sub'))
    .all<{ url: string; title: string; site_url: string | null }>();
  const opml = generateOpml({
    head: { title: 'kawaraban subscriptions' },
    body: {
      outlines: rows.results.map((row) => ({
        type: 'rss',
        text: row.title,
        title: row.title,
        xmlUrl: row.url,
        htmlUrl: row.site_url ?? undefined,
      })),
    },
  });
  return c.body(opml, 200, {
    'content-type': 'text/x-opml; charset=utf-8',
    'content-disposition': 'attachment; filename="kawaraban.opml"',
  });
});

type Outline = { xmlUrl?: string; outlines?: Outline[] };
const feedUrls = (outlines: Outline[] = []): string[] =>
  outlines.flatMap((outline) => [...(outline.xmlUrl ? [outline.xmlUrl] : []), ...feedUrls(outline.outlines)]);

/**
 * OPML import subscribes without fetching: each new feed is due immediately and
 * the cron fetches it, so one import never bursts requests at the listed hosts.
 */
app.post('/opml', async (c) => {
  const sub = c.get('sub');
  let urls: string[];
  try {
    urls = feedUrls(parseOpml(await c.req.text()).body?.outlines);
  } catch {
    throw new HttpError(400, 'invalid_opml');
  }
  if (urls.length > MAX_OPML_FEEDS) throw new HttpError(400, 'too_many_feeds');
  const results: { url: string; status: 'created' | 'exists' | 'invalid_url' }[] = [];
  for (const raw of urls) {
    const url = normalizeUrl(raw);
    if (!url) {
      results.push({ url: raw, status: 'invalid_url' });
      continue;
    }
    const feed =
      (await feedByUrl(c.env.DB, url)) ??
      (await c.env.DB.prepare(
        `INSERT INTO feeds (url, next_fetch_at) VALUES (?, 0)
         ON CONFLICT (url) DO UPDATE SET url = excluded.url RETURNING *`,
      )
        .bind(url)
        .first<FeedRow>());
    if (!feed) throw new Error('feed insert returned no row');
    results.push({ url, status: (await subscribe(c.env.DB, sub, feed.id)) ? 'created' : 'exists' });
  }
  return c.json({ results });
});

export default {
  fetch: app.fetch,

  async scheduled(controller, env) {
    const now = controller.scheduledTime;
    await enqueueDueFeeds(env.DB, env.FETCH_QUEUE, now);
    // Once a day (03:00 UTC run).
    if (new Date(now).getUTCHours() === 3 && new Date(now).getUTCMinutes() < 5) await pruneEntries(env.DB, now);
  },

  async queue(batch, env) {
    for (const message of batch.messages) {
      const now = Date.now();
      // The lease keeps a crashed or slow fetch from being retried before the minimum interval.
      const feed = await claimFeed(env.DB, message.body.feedId, now, now + MIN_INTERVAL_MIN * MINUTE);
      if (feed) await refreshFeed(env.DB, feed, now);
      message.ack();
    }
  },
} satisfies ExportedHandler<Env, FetchMessage>;
