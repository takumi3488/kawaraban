import { IonContent, IonNote, IonPage } from '@ionic/react';
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { completeLogin } from '../lib/auth';
import { useReader } from '../lib/useReader';

/** Web redirect target of Hosted Login. */
const CallbackPage: React.FC = () => {
  const { signedInNow } = useReader();
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);
  useEffect(() => {
    // The code is single-use; StrictMode's second effect run must not exchange it again.
    if (started.current) return;
    started.current = true;
    completeLogin(window.location.href).then(
      () => {
        signedInNow();
        navigate('/', { replace: true });
      },
      (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
    );
  }, [navigate, signedInNow]);
  return (
    <IonPage>
      <IonContent className="ion-padding">
        <IonNote color={error ? 'danger' : 'medium'}>
          {error ? `サインインできませんでした: ${error}` : 'サインインしています…'}
        </IonNote>
      </IonContent>
    </IonPage>
  );
};

export default CallbackPage;
