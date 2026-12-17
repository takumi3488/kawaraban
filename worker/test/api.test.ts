import {
  applyD1Migrations,
  createExecutionContext,
  createMessageBatch,
  createScheduledController,
} from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import type { Env, FetchMessage } from '../src/env';
import type { SyncPage } from '../src/store';

const testEnv = env as unknown as Env & { TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1] };
const ISSUER = 'https://issuer.test/e/env_test';
const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };

async function token(sub: string, overrides: { aud?: string; clientId?: string } = {}) {
  return new SignJWT({ client_id: overrides.clientId ?? 'cli_web' })
    .setProtectedHeader({ alg: 'ES256', typ: 'at+jwt', kid: 'k1' })
    .setIssuer(ISSUER)
    .setAudience(overrides.aud ?? 'https://kawaraban.onara.boo/api')
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);
}

/** Origin servers keyed by URL; each returns a fresh Response. Requests are recorded. */
let routes: Record<string, (request: Request) => Response> = {};
let requests: Request[] = [];

const rss = (guids: string[], extra = '') =>
  `<?xml version="1.0"?><rss version="2.0"><channel><title>Example</title><link>https://example.test/</link>${extra}` +
  guids
    .map(
      (guid) =>
        `<item><title>Post ${guid}</title><link>https://example.test/${guid}</link><guid>${guid}</guid><description>&lt;p&gt;${guid}&lt;/p&gt;</description></item>`,
    )
    .join('') +
  '</channel></rss>';

beforeEach(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  await testEnv.DB.batch(
    ['reads', 'entries', 'subscriptions', 'feeds']
      .map((table) => testEnv.DB.prepare(`DELETE FROM ${table}`))
      .concat(testEnv.DB.prepare('UPDATE counters SET value = 0')),
  );
  requests = [];
  routes = { [`${ISSUER}/oauth2/jwks`]: () => Response.json({ keys: [jwk] }) };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const handler = routes[request.url];
    if (!handler) return new Response('not found', { status: 404 });
    if (!request.url.startsWith(ISSUER)) requests.push(request);
    return handler(request);
  });
});
afterEach(() => vi.restoreAllMocks());

async function api(path: string, sub: string | null, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (sub) headers.set('authorization', `Bearer ${await token(sub)}`);
  return worker.fetch(
    new Request(`https://kawaraban.onara.boo/api${path}`, { ...init, headers }),
    testEnv,
    createExecutionContext(),
  );
}
const json = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

/** Pulls every page after `since`, as a client would. */
async function sync(sub: string, since = 0) {
  const pages: SyncPage[] = [await (await api(`/sync?since=${since}`, sub)).json()];
  while (pages.at(-1)!.cursor !== null) {
    const { head, cursor } = pages.at(-1)!;
    pages.push(await (await api(`/sync?since=${since}&head=${head}&cursor=${cursor}`, sub)).json());
  }
  return {
    rev: pages[0]!.head,
    subscriptions: pages[0]!.subscriptions,
    reads: Object.fromEntries(pages[0]!.reads.map((read) => [read.entryId, read.read])),
    entries: pages.flatMap((page) => page.entries),
    pages: pages.length,
  };
}

async function runQueue(feedIds: number[]) {
  const batch = createMessageBatch<FetchMessage>(
    'kawaraban-fetch',
    feedIds.map((feedId, i) => ({ id: `m${i}`, timestamp: Date.now(), attempts: 1, body: { feedId } })),
  );
  await worker.queue(batch, testEnv);
}

async function subscribeExample(sub = 'user-1', guids = ['a', 'b']) {
  routes['https://example.test/feed.xml'] = () =>
    new Response(rss(guids), { headers: { etag: '"v1"', 'content-type': 'application/rss+xml' } });
  const response = await api('/subscriptions', sub, json({ url: 'https://EXAMPLE.test/feed.xml#top' }));
  return (await response.json()) as { status: string; feedId: number };
}

const makeDue = (feedId: number) =>
  testEnv.DB.prepare('UPDATE feeds SET next_fetch_at = 0 WHERE id = ?').bind(feedId).run();
const feedRow = (feedId: number) =>
  testEnv.DB.prepare('SELECT * FROM feeds WHERE id = ?')
    .bind(feedId)
    .first<{ next_fetch_at: number; status: string; url: string }>();

describe('auth', () => {
  it('rejects missing tokens, wrong audiences and subjects outside the allow-list', async () => {
    expect((await api('/sync', null)).status).toBe(401);
    const wrongAudience = await worker.fetch(
      new Request('https://kawaraban.onara.boo/api/sync', {
        headers: { authorization: `Bearer ${await token('user-1', { aud: 'https://other.test/api' })}` },
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(wrongAudience.status).toBe(401);
    const stranger = await api('/sync', 'user-9');
    expect(stranger.status).toBe(403);
    expect(await stranger.json()).toEqual({ error: 'subject_not_allowed', sub: 'user-9' });
  });
});

describe('subscriptions', () => {
  it('subscribes once per normalized URL and returns the stored entries', async () => {
    const first = await subscribeExample();
    expect(first.status).toBe('created');
    expect((await subscribeExample()).status).toBe('exists');
    const state = await sync('user-1');
    expect(state.subscriptions).toMatchObject([
      { feedId: first.feedId, deleted: false, url: 'https://example.test/feed.xml' },
    ]);
    expect(state.entries.map((entry) => entry.title).sort()).toEqual(['Post a', 'Post b']);
  });

  it('follows a single advertised feed and asks to choose between several', async () => {
    const page = (links: string) => () =>
      new Response(`<html><head>${links}</head><body></body></html>`, { headers: { 'content-type': 'text/html' } });
    routes['https://example.test/feed.xml'] = () => new Response(rss(['a']));
    routes['https://example.test/one'] = page('<link rel="alternate" type="application/rss+xml" href="/feed.xml">');
    routes['https://example.test/two'] = page(
      '<link rel="alternate" type="application/rss+xml" href="/feed.xml" title="RSS"><link rel="alternate" type="application/atom+xml" href="/atom.xml" title="Atom">',
    );
    expect(
      await (await api('/subscriptions', 'user-1', json({ url: 'https://example.test/one' }))).json(),
    ).toMatchObject({
      status: 'created',
    });
    const two = await (await api('/subscriptions', 'user-1', json({ url: 'https://example.test/two' }))).json();
    expect(two).toEqual({
      status: 'choose',
      candidates: [
        { url: 'https://example.test/feed.xml', title: 'RSS' },
        { url: 'https://example.test/atom.xml', title: 'Atom' },
      ],
    });
  });
});

describe('fetching', () => {
  it('does not fetch before the feed is due, and a duplicate message fetches only once', async () => {
    const { feedId } = await subscribeExample();
    requests = [];
    await runQueue([feedId]);
    expect(requests).toHaveLength(0);

    await makeDue(feedId);
    routes['https://example.test/feed.xml'] = () => new Response(null, { status: 304, headers: { etag: '"v1"' } });
    await runQueue([feedId, feedId]);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.headers.get('if-none-match')).toBe('"v1"');
    expect(requests[0]!.headers.get('user-agent')).toContain('kawaraban');
    expect((await feedRow(feedId))!.next_fetch_at).toBeGreaterThanOrEqual(Date.now() + 14 * 60_000);
  });

  it('adds only new items on 200 and waits for Retry-After on 429', async () => {
    const { feedId } = await subscribeExample();
    await makeDue(feedId);
    routes['https://example.test/feed.xml'] = () => new Response(rss(['a', 'b', 'c']), { headers: { etag: '"v2"' } });
    await runQueue([feedId]);
    expect((await sync('user-1')).entries.map((entry) => entry.title).sort()).toEqual(['Post a', 'Post b', 'Post c']);

    await makeDue(feedId);
    routes['https://example.test/feed.xml'] = () =>
      new Response(null, { status: 429, headers: { 'retry-after': '7200' } });
    await runQueue([feedId]);
    expect((await feedRow(feedId))!.next_fetch_at).toBeGreaterThanOrEqual(Date.now() + 119 * 60_000);
  });

  it('sends feed title and status changes without resending entries', async () => {
    const { feedId } = await subscribeExample();
    const before = (await sync('user-1')).rev;
    await makeDue(feedId);
    routes['https://example.test/feed.xml'] = () =>
      new Response(rss(['a', 'b']).replace('<title>Example</title>', '<title>Renamed</title>'));
    await runQueue([feedId]);
    const renamed = await sync('user-1', before);
    expect(renamed.subscriptions).toMatchObject([{ feedId, title: 'Renamed', status: 'active' }]);
    expect(renamed.entries).toEqual([]);

    await makeDue(feedId);
    routes['https://example.test/feed.xml'] = () => new Response(null, { status: 410 });
    await runQueue([feedId]);
    expect((await sync('user-1', renamed.rev)).subscriptions).toMatchObject([{ feedId, status: 'gone' }]);
  });

  it('stops a gone feed and the cron no longer queues it', async () => {
    const { feedId } = await subscribeExample();
    await makeDue(feedId);
    routes['https://example.test/feed.xml'] = () => new Response(null, { status: 410 });
    await runQueue([feedId]);
    expect((await feedRow(feedId))!.status).toBe('gone');
    const send = vi.spyOn(testEnv.FETCH_QUEUE, 'sendBatch');
    await worker.scheduled(createScheduledController({ scheduledTime: Date.now() }), testEnv);
    expect(send).not.toHaveBeenCalled();
  });

  it('queues due feeds from the cron', async () => {
    const { feedId } = await subscribeExample();
    await makeDue(feedId);
    const send = vi.spyOn(testEnv.FETCH_QUEUE, 'sendBatch').mockResolvedValue({} as never);
    await worker.scheduled(createScheduledController({ scheduledTime: Date.now() }), testEnv);
    expect(send).toHaveBeenCalledWith([{ body: { feedId } }]);
  });

  it('updates the stored URL after a permanent redirect', async () => {
    const { feedId } = await subscribeExample();
    await makeDue(feedId);
    routes['https://example.test/feed.xml'] = () =>
      new Response(null, { status: 301, headers: { location: 'https://new.example.test/feed.xml' } });
    routes['https://new.example.test/feed.xml'] = () => new Response(rss(['a', 'b']));
    await runQueue([feedId]);
    expect((await feedRow(feedId))!.url).toBe('https://new.example.test/feed.xml');
  });
});

describe('read state', () => {
  const op = (device: string, n: number, entryId: number, read: boolean, t: number) => ({
    device,
    n,
    entryId,
    read,
    t,
  });

  it('keeps the newest operation regardless of arrival order and ignores replays', async () => {
    await subscribeExample();
    const { entries } = await sync('user-1');
    const entryId = entries[0]!.id;
    const web = op('web', 0, entryId, true, 1_000);
    const mobile = op('mobile', 0, entryId, false, 2_000);
    // The later unread from mobile arrives first; the older read from web arrives late, then again.
    expect(await (await api('/reads', 'user-1', json({ ops: [mobile] }))).json()).toEqual({
      applied: [{ device: 'mobile', n: 0 }],
      dropped: [],
    });
    await api('/reads', 'user-1', json({ ops: [web] }));
    await api('/reads', 'user-1', json({ ops: [web] }));
    expect((await sync('user-1')).reads[entryId]).toBe(false);

    const before = (await sync('user-1')).rev;
    await api('/reads', 'user-1', json({ ops: [op('web', 1, entryId, true, 3_000)] }));
    const delta = await sync('user-1', before);
    expect(delta.reads).toEqual({ [entryId]: true });
    expect(delta.entries).toEqual([]);
  });

  it('clamps device clocks that run ahead', async () => {
    await subscribeExample();
    const entryId = (await sync('user-1')).entries[0]!.id;
    await api('/reads', 'user-1', json({ ops: [op('web', 0, entryId, true, Date.now() + 86_400_000)] }));
    await api('/reads', 'user-1', json({ ops: [op('mobile', 0, entryId, false, Date.now() + 1_000)] }));
    expect((await sync('user-1')).reads[entryId]).toBe(false);
  });

  it('keeps users apart', async () => {
    await subscribeExample('user-1');
    await subscribeExample('user-2');
    const entryId = (await sync('user-1')).entries[0]!.id;
    await api('/reads', 'user-1', json({ ops: [op('web', 0, entryId, true, 1)] }));
    expect((await sync('user-2')).reads[entryId]).toBeUndefined();
  });

  it('drops operations for unsubscribed feeds and restores state on resubscribe', async () => {
    const { feedId } = await subscribeExample();
    const entryId = (await sync('user-1')).entries[0]!.id;
    await api('/reads', 'user-1', json({ ops: [op('web', 0, entryId, true, 1)] }));
    expect((await api(`/subscriptions/${feedId}`, 'user-1', { method: 'DELETE' })).status).toBe(204);

    const afterUnsubscribe = await sync('user-1');
    expect(afterUnsubscribe.subscriptions).toMatchObject([{ feedId, deleted: true }]);
    expect(afterUnsubscribe.entries).toEqual([]);
    expect(await (await api('/reads', 'user-1', json({ ops: [op('web', 1, entryId, false, 2)] }))).json()).toEqual({
      applied: [],
      dropped: [{ device: 'web', n: 1 }],
    });

    await subscribeExample();
    const delta = await sync('user-1', afterUnsubscribe.rev);
    expect(delta.subscriptions).toMatchObject([{ feedId, deleted: false }]);
    expect(delta.entries).toHaveLength(2);
    expect(delta.reads).toEqual({ [entryId]: true });
  });
});

describe('sync paging', () => {
  it("returns every entry across pages pinned to the first page's head", async () => {
    const guids = Array.from({ length: 70 }, (_, i) => `g${i}`);
    await subscribeExample('user-1', guids);
    const state = await sync('user-1');
    expect(state.pages).toBe(2);
    expect(new Set(state.entries.map((entry) => entry.id)).size).toBe(70);
  });
});

describe('OPML', () => {
  it('imports without fetching and exports the subscriptions', async () => {
    const opml = `<?xml version="1.0"?><opml version="2.0"><head><title>x</title></head><body>
      <outline text="Folder"><outline type="rss" text="A" xmlUrl="https://a.test/rss"/></outline>
      <outline type="rss" text="Bad" xmlUrl="ftp://b.test/rss"/></body></opml>`;
    const imported = await (await api('/opml', 'user-1', { method: 'POST', body: opml })).json();
    expect(imported).toEqual({
      results: [
        { url: 'https://a.test/rss', status: 'created' },
        { url: 'ftp://b.test/rss', status: 'invalid_url' },
      ],
    });
    expect(requests).toHaveLength(0);
    const exported = await (await api('/opml', 'user-1')).text();
    expect(exported).toContain('xmlUrl="https://a.test/rss"');
  });
});
