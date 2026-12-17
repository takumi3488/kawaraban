import { App } from '@capacitor/app';
import React, { useCallback, useEffect, useRef, useState } from 'react';

import { api, ApiError, describeError } from './api';
import { isSignedIn, listenForNativeCallback, signOut as clearTokens } from './auth';
import { applySync, emptyState, loadState, recordReads, saveState, type LocalState, type SyncPage } from './store';
import { ReaderContext, type Reader, type SyncStatus } from './useReader';

// Sync runs only from the list and feed screens, so an open article never changes under the reader.
const SYNC_PATHS = new Set(['/', '/feeds']);

export const ReaderProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [state, setState] = useState<LocalState | null>(null);
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [status, setStatus] = useState<SyncStatus>({ busy: false, error: null, lastSyncedAt: null });
  const stateRef = useRef<LocalState | null>(null);
  const running = useRef<Promise<void> | null>(null);

  const update = useCallback((next: (current: LocalState) => LocalState) => {
    if (!stateRef.current) return;
    stateRef.current = next(stateRef.current);
    setState(stateRef.current);
    void saveState(stateRef.current);
  }, []);

  useEffect(() => {
    void Promise.all([loadState(), isSignedIn()]).then(([loaded, signed]) => {
      stateRef.current = loaded;
      setState(loaded);
      setSignedIn(signed);
    });
    return listenForNativeCallback(
      () => setSignedIn(true),
      (message) => setAuthError(message),
    );
  }, []);

  const sync = useCallback(() => {
    // Single flight: a second request while one runs waits for it.
    running.current ??= (async () => {
      const start = stateRef.current;
      if (!start) return;
      setStatus((current) => ({ ...current, busy: true }));
      try {
        const sent = start.pending.slice(0, 500);
        if (sent.length > 0) await api('/reads', { method: 'POST', body: JSON.stringify({ ops: sent }) });
        const pages: SyncPage[] = [await api<SyncPage>(`/sync?since=${start.rev}`)];
        for (let last = pages[0]!; last.cursor !== null; last = pages.at(-1)!) {
          pages.push(await api<SyncPage>(`/sync?since=${start.rev}&head=${last.head}&cursor=${last.cursor}`));
        }
        update((current) => applySync(current, pages, sent, Date.now()));
        setStatus({ busy: false, error: null, lastSyncedAt: Date.now() });
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) setSignedIn(false);
        setStatus((current) => ({ ...current, busy: false, error: describeError(error) }));
      }
    })().finally(() => {
      running.current = null;
    });
    return running.current;
  }, [update]);

  useEffect(() => {
    const handle = App.addListener('resume', () => {
      if (SYNC_PATHS.has(window.location.pathname)) void sync();
    });
    return () => void handle.then((listener) => listener.remove());
  }, [sync]);

  const value: Reader = {
    state,
    signedIn,
    authError,
    status,
    sync,
    setRead: (changes) => update((current) => recordReads(current, changes, Date.now())),
    signedInNow: () => {
      setAuthError(null);
      setSignedIn(true);
    },
    signOut: async () => {
      await clearTokens();
      // The copy belongs to the signed-in account; unsent operations are discarded with it.
      update((current) => emptyState(current.device));
      setSignedIn(false);
    },
  };
  return <ReaderContext.Provider value={value}>{children}</ReaderContext.Provider>;
};
