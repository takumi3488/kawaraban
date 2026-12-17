import {
  IonButton,
  IonButtons,
  IonChip,
  IonContent,
  IonHeader,
  IonItem,
  IonLabel,
  IonList,
  IonNote,
  IonPage,
  IonRefresher,
  IonRefresherContent,
  IonSegment,
  IonSegmentButton,
  IonTitle,
  IonToolbar,
  useIonViewDidEnter,
  useIonViewWillLeave,
} from '@ionic/react';
import { useRef, useState } from 'react';

import SyncLine from '../components/SyncLine';
import { isUnread } from '../lib/store';
import { useReader } from '../lib/useReader';

const SYNC_INTERVAL_MS = 5 * 60 * 1000;

const ListPage: React.FC = () => {
  const { state, sync, setRead } = useReader();
  const [mode, setMode] = useState<'unread' | 'all'>('unread');
  const [feedId, setFeedId] = useState<number | null>(null);
  const timer = useRef<number | undefined>(undefined);
  // Reference time for the 31-day unread cutoff; refreshed with each sync.
  const [now, setNow] = useState(() => Date.now());

  useIonViewDidEnter(() => {
    const run = () => void sync().then(() => setNow(Date.now()));
    run();
    timer.current = window.setInterval(run, SYNC_INTERVAL_MS);
  });
  useIonViewWillLeave(() => window.clearInterval(timer.current));

  if (!state) return null;
  const subscriptions = Object.values(state.subscriptions).sort((a, b) => a.title.localeCompare(b.title));
  const entries = Object.values(state.entries)
    .filter((entry) => state.subscriptions[entry.feedId] && (feedId === null || entry.feedId === feedId))
    .filter((entry) => mode === 'all' || isUnread(state, entry, now))
    .sort((a, b) => (b.publishedAt ?? b.createdAt) - (a.publishedAt ?? a.createdAt));
  const unreadShown = entries.filter((entry) => isUnread(state, entry, now));

  return (
    <IonPage>
      <IonHeader>
        <IonToolbar>
          <IonTitle>kawaraban</IonTitle>
          <IonButtons slot="end">
            <IonButton routerLink="/feeds">フィード</IonButton>
          </IonButtons>
        </IonToolbar>
        <IonToolbar>
          <IonSegment value={mode} onIonChange={(event) => setMode(event.detail.value === 'all' ? 'all' : 'unread')}>
            <IonSegmentButton value="unread">
              <IonLabel>未読</IonLabel>
            </IonSegmentButton>
            <IonSegmentButton value="all">
              <IonLabel>すべて</IonLabel>
            </IonSegmentButton>
          </IonSegment>
        </IonToolbar>
      </IonHeader>
      <IonContent>
        <IonRefresher slot="fixed" onIonRefresh={(event) => void sync().finally(() => event.detail.complete())}>
          <IonRefresherContent />
        </IonRefresher>
        <SyncLine />
        <div className="ion-padding-horizontal">
          <IonChip outline={feedId !== null} onClick={() => setFeedId(null)}>
            すべてのフィード
          </IonChip>
          {subscriptions.map((subscription) => (
            <IonChip
              key={subscription.feedId}
              outline={feedId !== subscription.feedId}
              onClick={() => setFeedId(subscription.feedId)}
            >
              {subscription.title || subscription.url}
            </IonChip>
          ))}
        </div>
        {unreadShown.length > 0 && (
          // Marks only what this screen shows; items that arrive later stay unread.
          <IonButton
            fill="clear"
            size="small"
            onClick={() => setRead(unreadShown.map((entry) => ({ entryId: entry.id, read: true })))}
          >
            表示中の {unreadShown.length} 件を既読にする
          </IonButton>
        )}
        <IonList data-testid="entries">
          {entries.map((entry) => (
            <IonItem key={entry.id} routerLink={`/entries/${entry.id}`} detail={false}>
              <IonLabel>
                <h2 style={{ fontWeight: isUnread(state, entry, now) ? 700 : 400 }}>{entry.title}</h2>
                <p>
                  {state.subscriptions[entry.feedId]?.title} ・{' '}
                  {new Date(entry.publishedAt ?? entry.createdAt).toLocaleString('ja-JP')}
                </p>
              </IonLabel>
            </IonItem>
          ))}
        </IonList>
        {entries.length === 0 && (
          <IonNote className="ion-padding" style={{ display: 'block' }}>
            {subscriptions.length === 0 ? '「フィード」から購読を追加してください。' : '記事はありません。'}
          </IonNote>
        )}
      </IonContent>
    </IonPage>
  );
};

export default ListPage;
