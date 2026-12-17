import { createContext, useContext } from 'react';

import type { LocalState } from './store';

export interface SyncStatus {
  busy: boolean;
  /** Last failure shown inline; null after a successful sync. */
  error: string | null;
  lastSyncedAt: number | null;
}

export interface Reader {
  state: LocalState | null;
  signedIn: boolean | null;
  authError: string | null;
  status: SyncStatus;
  sync: () => Promise<void>;
  setRead: (changes: { entryId: number; read: boolean }[]) => void;
  signedInNow: () => void;
  signOut: () => Promise<void>;
}

export const ReaderContext = createContext<Reader | null>(null);

export function useReader(): Reader {
  const reader = useContext(ReaderContext);
  if (!reader) throw new Error('useReader outside ReaderProvider');
  return reader;
}
