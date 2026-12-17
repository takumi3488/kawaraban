import { Browser } from '@capacitor/browser';
import { Capacitor } from '@capacitor/core';
import {
  IonBackButton,
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonNote,
  IonPage,
  IonTitle,
  IonToolbar,
  useIonViewWillEnter,
} from '@ionic/react';
import DOMPurify from 'dompurify';
import { useMemo } from 'react';
import { useParams } from 'react-router-dom';

import { useReader } from '../lib/useReader';

function openExternal(url: string) {
  if (Capacitor.isNativePlatform()) void Browser.open({ url });
  else window.open(url, '_blank', 'noopener,noreferrer');
}

const ArticlePage: React.FC = () => {
  const { id } = useParams();
  const entryId = Number(id);
  const { state, setRead } = useReader();
  const entry = state?.entries[entryId];

  // Opening an article marks it read (no-op when it already is).
  const present = entry !== undefined;
  useIonViewWillEnter(() => {
    if (present) setRead([{ entryId, read: true }]);
  }, [entryId, present]);

  // Feed HTML is untrusted: sanitize (no forms or CSS that could imitate the app's UI),
  // then let links open outside the app.
  const html = useMemo(
    () =>
      entry
        ? DOMPurify.sanitize(entry.content, {
            FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select'],
            FORBID_ATTR: ['style'],
          })
        : '',
    [entry],
  );
  const onContentClick = (event: React.MouseEvent) => {
    const link = (event.target as HTMLElement).closest('a');
    if (!link?.href) return;
    event.preventDefault();
    openExternal(link.href);
  };

  const read = Boolean(state?.reads[entryId]);
  return (
    <IonPage>
      <IonHeader>
        <IonToolbar>
          <IonButtons slot="start">
            <IonBackButton defaultHref="/" text="戻る" />
          </IonButtons>
          <IonTitle>{entry ? state?.subscriptions[entry.feedId]?.title : ''}</IonTitle>
        </IonToolbar>
      </IonHeader>
      <IonContent className="ion-padding">
        {entry ? (
          <article>
            <h1>{entry.title}</h1>
            <IonNote>
              {entry.author ? `${entry.author} ・ ` : ''}
              {new Date(entry.publishedAt ?? entry.createdAt).toLocaleString('ja-JP')}
            </IonNote>
            <div>
              <IonButton size="small" fill="outline" onClick={() => setRead([{ entryId, read: !read }])}>
                {read ? '未読に戻す' : '既読にする'}
              </IonButton>
              {entry.url && (
                <IonButton size="small" fill="clear" onClick={() => openExternal(entry.url!)}>
                  元の記事を開く
                </IonButton>
              )}
            </div>
            <div className="article-body" onClick={onContentClick} dangerouslySetInnerHTML={{ __html: html }} />
          </article>
        ) : (
          <IonNote>この記事は見つかりません（購読解除または保存期間切れ）。</IonNote>
        )}
      </IonContent>
    </IonPage>
  );
};

export default ArticlePage;
