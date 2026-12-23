import { describe, expect, test } from 'bun:test';

import { applySync, emptyState, isUnread, recordReads, type Entry, type SyncPage } from './store';

const NOW = Date.UTC(2026, 11, 17);
const entry = (id: number, feedId: number, ageDays = 0): Entry => ({
  id,
  feedId,
  title: `e${id}`,
  url: null,
  author: null,
  publishedAt: null,
  createdAt: NOW - ageDays * 86_400_000,
  content: '',
});
const feed = (feedId: number, deleted = false) => ({
  feedId,
  deleted,
  title: `f${feedId}`,
  url: `https://f${feedId}.test/`,
  siteUrl: null,
  status: 'active',
  lastError: null,
});
const page = (partial: Partial<SyncPage>): SyncPage => ({
  head: 10,
  cursor: null,
  subscriptions: [],
  reads: [],
  entries: [],
  ...partial,
});

describe('local copy', () => {
  test('server read state replaces the copy except where an unsent operation exists', () => {
    let state = applySync(
      emptyState('web'),
      [page({ subscriptions: [feed(1)], entries: [entry(1, 1), entry(2, 1)] })],
      [],
      NOW,
    );
    const sent = recordReads(state, [{ entryId: 1, read: true }], NOW);
    // Recorded while the sync was in flight: must survive the server's older answer.
    state = recordReads(sent, [{ entryId: 2, read: true }], NOW);
    state = applySync(
      state,
      [
        page({
          head: 20,
          reads: [
            { entryId: 1, read: true },
            { entryId: 2, read: false },
          ],
        }),
      ],
      sent.pending,
      NOW,
    );
    expect(state.rev).toBe(20);
    expect(state.reads).toEqual({ 1: true, 2: true });
    expect(state.pending.map((op) => op.entryId)).toEqual([2]);
  });

  test('an unsubscribed feed disappears with its entries', () => {
    let state = applySync(
      emptyState('web'),
      [page({ subscriptions: [feed(1), feed(2)], entries: [entry(1, 1), entry(2, 2)] })],
      [],
      NOW,
    );
    state = applySync(state, [page({ subscriptions: [feed(1, true)] })], [], NOW);
    expect(Object.keys(state.subscriptions)).toEqual(['2']);
    expect(Object.keys(state.entries)).toEqual(['2']);
  });

  test('entries from later pages are kept and old ones age out of the unread list', () => {
    const state = applySync(
      emptyState('web'),
      [
        page({ subscriptions: [feed(1)], entries: [entry(1, 1)], cursor: 5 }),
        page({ entries: [entry(2, 1, 40), entry(3, 1, 100)] }),
      ],
      [],
      NOW,
    );
    expect(Object.keys(state.entries)).toEqual(['1', '2']);
    expect(isUnread(state, state.entries[1]!, NOW)).toBe(true);
    expect(isUnread(state, state.entries[2]!, NOW)).toBe(false);
  });

  test('marking an already read entry makes no operation', () => {
    const state = recordReads(emptyState('web'), [{ entryId: 1, read: true }], NOW);
    expect(recordReads(state, [{ entryId: 1, read: true }], NOW)).toBe(state);
    expect(recordReads(state, [{ entryId: 1, read: false }], NOW).pending.map((op) => op.n)).toEqual([0, 1]);
  });
});
