import { IonApp, IonRouterOutlet, setupIonicReact } from '@ionic/react';
import { IonReactRouter } from '@ionic/react-router';
import { Navigate, Route } from 'react-router-dom';

import { ReaderProvider } from './lib/reader';
import { useReader } from './lib/useReader';
import ArticlePage from './pages/ArticlePage';
import CallbackPage from './pages/CallbackPage';
import FeedsPage from './pages/FeedsPage';
import ListPage from './pages/ListPage';
import SignInPage from './pages/SignInPage';

/* Core CSS required for Ionic components to work properly */
import '@ionic/react/css/core.css';

/* Basic CSS for apps built with Ionic */
import '@ionic/react/css/normalize.css';
import '@ionic/react/css/structure.css';
import '@ionic/react/css/typography.css';

/* Optional CSS utils that can be commented out */
import '@ionic/react/css/padding.css';
import '@ionic/react/css/float-elements.css';
import '@ionic/react/css/text-alignment.css';
import '@ionic/react/css/text-transformation.css';
import '@ionic/react/css/flex-utils.css';
import '@ionic/react/css/display.css';

/**
 * Ionic Dark Mode
 * -----------------------------------------------------
 * For more info, please see:
 * https://ionicframework.com/docs/theming/dark-mode
 */

/* import '@ionic/react/css/palettes/dark.always.css'; */
/* import '@ionic/react/css/palettes/dark.class.css'; */
import '@ionic/react/css/palettes/dark.system.css';

/* Theme variables */
import './theme/variables.css';

setupIonicReact();

// Three screens (list, article, feeds) and no modal UI: results and errors are shown inline.
const Routes: React.FC = () => {
  const { signedIn } = useReader();
  if (signedIn === null) return null;
  return (
    <IonRouterOutlet>
      <Route path="/callback" element={<CallbackPage />} />
      <Route path="/" element={signedIn ? <ListPage /> : <SignInPage />} />
      <Route path="/entries/:id" element={signedIn ? <ArticlePage /> : <Navigate to="/" replace />} />
      <Route path="/feeds" element={signedIn ? <FeedsPage /> : <Navigate to="/" replace />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </IonRouterOutlet>
  );
};

const App: React.FC = () => (
  <IonApp>
    <ReaderProvider>
      <IonReactRouter>
        <Routes />
      </IonReactRouter>
    </ReaderProvider>
  </IonApp>
);

export default App;
