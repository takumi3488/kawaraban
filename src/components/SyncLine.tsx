import { IonNote } from '@ionic/react';

import { useReader } from '../lib/useReader';

/** Inline sync status (no toasts or dialogs). */
const SyncLine: React.FC = () => {
  const { state, status } = useReader();
  const pending = state?.pending.length ?? 0;
  const text = status.busy
    ? '同期中…'
    : (status.error ??
      (status.lastSyncedAt ? `同期済み ${new Date(status.lastSyncedAt).toLocaleTimeString('ja-JP')}` : ''));
  return (
    <IonNote
      className="ion-padding-horizontal"
      color={status.error ? 'danger' : 'medium'}
      style={{ display: 'block', fontSize: 12 }}
      data-testid="sync-status"
    >
      {text}
      {pending > 0 && ` ・未送信 ${pending} 件`}
    </IonNote>
  );
};

export default SyncLine;
