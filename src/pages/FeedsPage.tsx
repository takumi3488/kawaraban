import { Capacitor } from '@capacitor/core';
import {
  IonBackButton,
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonInput,
  IonItem,
  IonLabel,
  IonList,
  IonListHeader,
  IonNote,
  IonPage,
  IonTextarea,
  IonTitle,
  IonToolbar,
  useIonViewDidEnter,
} from '@ionic/react';
import { useState } from 'react';

import SyncLine from '../components/SyncLine';
import { api, describeError } from '../lib/api';
import { useReader } from '../lib/useReader';

type SubscribeResponse =
  { status: 'created' | 'exists'; feedId: number } | { status: 'choose'; candidates: { url: string; title: string }[] };

const SUBSCRIBE_ERRORS: Record<string, string> = {
  invalid_url: 'URL が正しくありません',
  fetch_failed: '取得できませんでした',
  not_a_feed: 'フィードが見つかりませんでした',
};

const FeedsPage: React.FC = () => {
  const { state, sync, signOut } = useReader();
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<{ url: string; title: string }[]>([]);
  // Unsubscribed rows stay on screen with an inline undo instead of a confirmation dialog.
  const [removed, setRemoved] = useState<{ feedId: number; title: string; url: string }[]>([]);
  const [opml, setOpml] = useState<string | null>(null);

  useIonViewDidEnter(() => void sync());

  const subscribe = async (target: string) => {
    setBusy(true);
    setMessage(null);
    try {
      const result = await api<SubscribeResponse>('/subscriptions', {
        method: 'POST',
        body: JSON.stringify({ url: target }),
      });
      if (result.status === 'choose') {
        setCandidates(result.candidates);
        setMessage('複数のフィードがあります。購読するものを選んでください。');
      } else {
        setCandidates([]);
        setUrl('');
        setRemoved((rows) => rows.filter((row) => row.feedId !== result.feedId));
        setMessage(result.status === 'created' ? '購読しました' : 'すでに購読しています');
        await sync();
      }
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      setMessage(SUBSCRIBE_ERRORS[code] ?? describeError(error));
    } finally {
      setBusy(false);
    }
  };

  const unsubscribe = async (feedId: number) => {
    const subscription = state?.subscriptions[feedId];
    if (!subscription) return;
    try {
      await api(`/subscriptions/${feedId}`, { method: 'DELETE' });
      setRemoved((rows) => [...rows, { feedId, title: subscription.title, url: subscription.url }]);
      await sync();
    } catch (error) {
      setMessage(describeError(error));
    }
  };

  const importOpml = async (file: File) => {
    try {
      const { results } = await api<{ results: { status: string }[] }>('/opml', {
        method: 'POST',
        headers: { 'content-type': 'text/x-opml' },
        body: await file.text(),
      });
      const count = (status: string) => results.filter((result) => result.status === status).length;
      setMessage(`取り込み: 追加 ${count('created')}・購読済み ${count('exists')}・無効 ${count('invalid_url')}`);
      await sync();
    } catch (error) {
      setMessage(describeError(error));
    }
  };

  const exportOpml = async () => {
    try {
      const text = await api<string>('/opml');
      if (Capacitor.isNativePlatform()) {
        // WebView downloads do not reach the file system; show the text for copying instead.
        setOpml(text);
        return;
      }
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([text], { type: 'text/x-opml' }));
      link.download = 'kawaraban.opml';
      link.click();
      URL.revokeObjectURL(link.href);
    } catch (error) {
      setMessage(describeError(error));
    }
  };

  const subscriptions = Object.values(state?.subscriptions ?? {}).sort((a, b) => a.title.localeCompare(b.title));
  return (
    <IonPage>
      <IonHeader>
        <IonToolbar>
          <IonButtons slot="start">
            <IonBackButton defaultHref="/" text="戻る" />
          </IonButtons>
          <IonTitle>フィード</IonTitle>
        </IonToolbar>
      </IonHeader>
      <IonContent>
        <SyncLine />
        <form
          className="ion-padding"
          onSubmit={(event) => {
            event.preventDefault();
            void subscribe(url);
          }}
        >
          <IonInput
            label="フィードまたはサイトの URL"
            labelPlacement="stacked"
            type="url"
            value={url}
            onIonInput={(event) => setUrl(String(event.detail.value ?? ''))}
            placeholder="https://example.com/feed.xml"
          />
          <IonButton type="submit" disabled={busy || url.trim() === ''}>
            {busy ? '確認中…' : '購読する'}
          </IonButton>
          {message && (
            <IonNote style={{ display: 'block' }} data-testid="feeds-message">
              {message}
            </IonNote>
          )}
        </form>
        {candidates.length > 0 && (
          <IonList>
            {candidates.map((candidate) => (
              <IonItem key={candidate.url}>
                <IonLabel>
                  <h3>{candidate.title}</h3>
                  <p>{candidate.url}</p>
                </IonLabel>
                <IonButton slot="end" onClick={() => void subscribe(candidate.url)}>
                  これを購読
                </IonButton>
              </IonItem>
            ))}
          </IonList>
        )}
        <IonList>
          <IonListHeader>購読中</IonListHeader>
          {subscriptions.map((subscription) => (
            <IonItem key={subscription.feedId}>
              <IonLabel>
                <h3>{subscription.title || subscription.url}</h3>
                <p>{subscription.url}</p>
                {subscription.status !== 'active' && (
                  <p style={{ color: 'var(--ion-color-danger)' }}>
                    停止中（{subscription.lastError}）。購読し直すと再開します。
                  </p>
                )}
              </IonLabel>
              <IonButton slot="end" fill="outline" color="medium" onClick={() => void unsubscribe(subscription.feedId)}>
                購読解除
              </IonButton>
            </IonItem>
          ))}
          {removed.map((row) => (
            <IonItem key={`removed-${row.feedId}`}>
              <IonLabel color="medium">
                <h3>{row.title || row.url}</h3>
                <p>購読を解除しました</p>
              </IonLabel>
              <IonButton slot="end" fill="clear" onClick={() => void subscribe(row.url)}>
                元に戻す
              </IonButton>
            </IonItem>
          ))}
        </IonList>
        <IonList>
          <IonListHeader>OPML</IonListHeader>
          <IonItem>
            <label>
              取り込む{' '}
              <input
                type="file"
                accept=".opml,.xml,text/xml,text/x-opml"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) void importOpml(file);
                  event.target.value = '';
                }}
              />
            </label>
          </IonItem>
          <IonItem button onClick={() => void exportOpml()}>
            書き出す
          </IonItem>
          {opml && <IonTextarea readonly autoGrow value={opml} />}
        </IonList>
        <IonList>
          <IonListHeader>アカウント</IonListHeader>
          <IonItem button onClick={() => void signOut()}>
            サインアウト
          </IonItem>
        </IonList>
      </IonContent>
    </IonPage>
  );
};

export default FeedsPage;
