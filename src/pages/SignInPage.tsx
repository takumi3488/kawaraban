import { IonButton, IonContent, IonHeader, IonNote, IonPage, IonTitle, IonToolbar } from '@ionic/react';
import { useState } from 'react';

import { startLogin } from '../lib/auth';
import { useReader } from '../lib/useReader';

const SignInPage: React.FC = () => {
  const { authError } = useReader();
  const [error, setError] = useState<string | null>(null);
  return (
    <IonPage>
      <IonHeader>
        <IonToolbar>
          <IonTitle>kawaraban</IonTitle>
        </IonToolbar>
      </IonHeader>
      <IonContent className="ion-padding">
        <p>購読と既読を Web とモバイルで同期する RSS リーダーです。</p>
        <IonButton onClick={() => startLogin().catch((cause: unknown) => setError(String(cause)))}>
          サインイン
        </IonButton>
        {(error ?? authError) && (
          <IonNote color="danger" style={{ display: 'block' }}>
            サインインできませんでした: {error ?? authError}
          </IonNote>
        )}
      </IonContent>
    </IonPage>
  );
};

export default SignInPage;
