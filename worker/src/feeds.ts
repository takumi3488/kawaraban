import { parseFeed } from 'feedsmith';

const USER_AGENT = 'kawaraban/1.0 (+https://github.com/takumi3488/kawaraban)';
const ACCEPT =
  'application/rss+xml, application/atom+xml, application/feed+json, application/json;q=0.9, application/xml;q=0.9, text/xml;q=0.9, text/html;q=0.5, */*;q=0.1';
const TIMEOUT_MS = 20_000;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const MAX_CONTENT_CHARS = 256 * 1024;
export const MAX_ITEMS = 100;

export const MIN_INTERVAL_MIN = 15;
export const DEFAULT_INTERVAL_MIN = 60;
export const MAX_INTERVAL_MIN = 24 * 60;
export const PARSE_ERROR_LIMIT = 3;
const MINUTE = 60_000;

/** Normalized feed URL: http(s) only, no credentials, no fragment; URL lowercases scheme/host and drops default ports. */
export function normalizeUrl(input: string): string | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return null;
  url.hash = '';
  return url.href;
}

export type Validators = { etag: string | null; lastModified: string | null };

export type GetResult =
  | {
      kind: 'ok';
      /** Final URL after redirects. */
      url: string;
      /** Set when every redirect hop was permanent (301/308). */
      movedTo: string | null;
      body: string;
      contentType: string;
      validators: Validators;
      maxAgeS: number | null;
    }
  | { kind: 'not_modified'; validators: Validators; maxAgeS: number | null }
  | { kind: 'retry_later'; status: number; retryAfterMs: number | null }
  | { kind: 'gone' }
  | { kind: 'error'; message: string };

export function parseRetryAfter(value: string | null, now: number): number | null {
  if (!value) return null;
  if (/^\d+$/.test(value.trim())) return Number(value.trim()) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

function maxAge(headers: Headers): number | null {
  const match = headers.get('cache-control')?.match(/max-age=(\d+)/i);
  return match ? Number(match[1]) : null;
}

async function readCapped(response: Response): Promise<string | null> {
  const length = Number(response.headers.get('content-length') ?? '0');
  if (length > MAX_BODY_BYTES || !response.body) {
    await response.body?.cancel();
    return length > MAX_BODY_BYTES ? null : '';
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** Conditional GET that follows redirects itself so permanent moves can update the stored URL. */
export async function conditionalGet(url: string, validators: Validators, now: number): Promise<GetResult> {
  let current = url;
  let permanent = true;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const headers: Record<string, string> = { 'user-agent': USER_AGENT, accept: ACCEPT };
    // Validators belong to the stored URL; a redirected target gets an unconditional request.
    if (current === url) {
      if (validators.etag) headers['if-none-match'] = validators.etag;
      if (validators.lastModified) headers['if-modified-since'] = validators.lastModified;
    }
    let response: Response;
    try {
      response = await fetch(current, { headers, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (error) {
      return { kind: 'error', message: error instanceof Error ? error.message : 'fetch failed' };
    }
    const status = response.status;
    if (status >= 300 && status < 400 && status !== 304) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      const next = location ? normalizeUrl(new URL(location, current).href) : null;
      if (!next) return { kind: 'error', message: `redirect ${status} without a valid location` };
      permanent &&= status === 301 || status === 308;
      current = next;
      continue;
    }
    if (status === 304) {
      return {
        kind: 'not_modified',
        validators: {
          etag: response.headers.get('etag') ?? validators.etag,
          lastModified: response.headers.get('last-modified') ?? validators.lastModified,
        },
        maxAgeS: maxAge(response.headers),
      };
    }
    if (status === 410) {
      await response.body?.cancel();
      return { kind: 'gone' };
    }
    if (status === 429 || status === 503) {
      await response.body?.cancel();
      return { kind: 'retry_later', status, retryAfterMs: parseRetryAfter(response.headers.get('retry-after'), now) };
    }
    if (!response.ok) {
      await response.body?.cancel();
      return { kind: 'error', message: `HTTP ${status}` };
    }
    const body = await readCapped(response).catch(() => null);
    if (body === null) return { kind: 'error', message: 'response body is too large or unreadable' };
    return {
      kind: 'ok',
      url: current,
      movedTo: current !== url && permanent ? current : null,
      body,
      contentType: response.headers.get('content-type') ?? '',
      validators: { etag: response.headers.get('etag'), lastModified: response.headers.get('last-modified') },
      maxAgeS: maxAge(response.headers),
    };
  }
  return { kind: 'error', message: 'too many redirects' };
}

export interface ParsedItem {
  guid: string;
  title: string;
  url: string | null;
  author: string | null;
  publishedAt: number | null;
  content: string;
}

export interface ParsedFeed {
  title: string;
  siteUrl: string | null;
  ttlMin: number | null;
  items: ParsedItem[];
}

type Text = string | { value?: string } | undefined | null;
const text = (value: Text): string => (typeof value === 'string' ? value : (value?.value ?? '')).trim();
const time = (value: string | undefined): number | null => {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
};
const absolute = (value: string | undefined, base: string): string | null => {
  if (!value) return null;
  try {
    return new URL(value, base).href;
  } catch {
    return null;
  }
};

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Parses RSS, Atom, RDF or JSON Feed into the stored shape. Throws when the body is not a feed. */
export async function parseFeedBody(body: string, baseUrl: string): Promise<ParsedFeed> {
  const { format, feed } = parseFeed(body);
  const items: { id: string | null; item: Omit<ParsedItem, 'guid'> }[] = [];
  let title = '';
  let siteUrl: string | null = null;
  let ttlMin: number | null = null;
  if (format === 'rss') {
    title = text(feed.title);
    siteUrl = absolute(feed.link, baseUrl);
    ttlMin = typeof feed.ttl === 'number' ? feed.ttl : null;
    for (const item of feed.items ?? []) {
      items.push({
        id: text(item.guid) || null,
        item: {
          title: text(item.title),
          url: absolute(item.link, baseUrl),
          author: text(item.authors?.[0]?.name) || text(item.dc?.creators?.[0]) || null,
          publishedAt: time(item.pubDate) ?? time(item.dc?.dates?.[0]),
          content: item.content?.encoded ?? text(item.description),
        },
      });
    }
  } else if (format === 'rdf') {
    title = text(feed.title);
    siteUrl = absolute(feed.link, baseUrl);
    for (const item of feed.items ?? []) {
      items.push({
        id: null,
        item: {
          title: text(item.title),
          url: absolute(item.link, baseUrl),
          author: text(item.dc?.creators?.[0]) || null,
          publishedAt: time(item.dc?.dates?.[0]),
          content: item.content?.encoded ?? text(item.description),
        },
      });
    }
  } else if (format === 'atom') {
    title = text(feed.title);
    const alternate = feed.links?.find((link) => !link.rel || link.rel === 'alternate');
    siteUrl = absolute(alternate?.href, baseUrl);
    for (const entry of feed.entries ?? []) {
      const link =
        entry.links?.find((candidate) => !candidate.rel || candidate.rel === 'alternate') ?? entry.links?.[0];
      items.push({
        id: text(entry.id) || null,
        item: {
          title: text(entry.title),
          url: absolute(link?.href, baseUrl),
          author: text(entry.authors?.[0]?.name) || null,
          publishedAt: time(entry.published) ?? time(entry.updated),
          content: text(entry.content) || text(entry.summary),
        },
      });
    }
  } else {
    title = text(feed.title);
    siteUrl = absolute(feed.home_page_url, baseUrl);
    for (const item of feed.items ?? []) {
      items.push({
        id: item.id ? String(item.id) : null,
        item: {
          title: text(item.title),
          url: absolute(item.url, baseUrl),
          author: text(item.authors?.[0]?.name) || null,
          publishedAt: time(item.date_published) ?? time(item.date_modified),
          content: item.content_html ?? escapeHtml(item.content_text ?? item.summary ?? ''),
        },
      });
    }
  }
  const parsed: ParsedItem[] = [];
  for (const { id, item } of items.slice(0, MAX_ITEMS)) {
    const guid = id ?? item.url ?? (await sha256(`${item.title}\n${item.publishedAt ?? ''}\n${item.content}`));
    parsed.push({
      ...item,
      title: item.title || item.url || '(untitled)',
      content: item.content.slice(0, MAX_CONTENT_CHARS),
      guid,
    });
  }
  return { title: title || new URL(baseUrl).host, siteUrl, ttlMin, items: parsed };
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

export interface Candidate {
  url: string;
  title: string;
}

const FEED_TYPES = new Set([
  'application/rss+xml',
  'application/atom+xml',
  'application/feed+json',
  'application/json',
]);

/** Feed links advertised by an HTML page (`<link rel="alternate" type="…">`). */
export async function discoverFeeds(html: string, baseUrl: string): Promise<Candidate[]> {
  const found = new Map<string, Candidate>();
  const rewriter = new HTMLRewriter().on('link', {
    element(element) {
      const rel = (element.getAttribute('rel') ?? '').toLowerCase().split(/\s+/);
      const type = (element.getAttribute('type') ?? '').toLowerCase().split(';')[0]?.trim() ?? '';
      const href = element.getAttribute('href');
      if (!rel.includes('alternate') || !FEED_TYPES.has(type) || !href) return;
      const url = normalizeUrl(new URL(href, baseUrl).href);
      if (url && !found.has(url)) found.set(url, { url, title: element.getAttribute('title') ?? url });
    },
  });
  await rewriter.transform(new Response(html)).text();
  return [...found.values()];
}

/** Next poll interval: shorter when the feed had new items, longer when it did not. */
export function nextInterval(currentMin: number, hadNewItems: boolean): number {
  const next = hadNewItems ? currentMin / 2 : currentMin * 1.5;
  return Math.round(Math.min(MAX_INTERVAL_MIN, Math.max(MIN_INTERVAL_MIN, next)));
}

/** Earliest next fetch: the interval, stretched by Retry-After, Cache-Control max-age and RSS ttl. */
export function nextFetchAt(
  now: number,
  intervalMin: number,
  hints: { retryAfterMs?: number | null; maxAgeS?: number | null; ttlMin?: number | null } = {},
): number {
  return (
    now +
    Math.max(
      Math.max(MIN_INTERVAL_MIN, intervalMin) * MINUTE,
      hints.retryAfterMs ?? 0,
      (hints.maxAgeS ?? 0) * 1000,
      Math.min(hints.ttlMin ?? 0, MAX_INTERVAL_MIN) * MINUTE,
    )
  );
}

/** Backoff after transport or server errors: 15 min × 2^(n-1), at most a day. */
export function backoffMs(errorCount: number): number {
  return Math.min(MAX_INTERVAL_MIN, MIN_INTERVAL_MIN * 2 ** Math.max(0, errorCount - 1)) * MINUTE;
}
