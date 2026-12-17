import { Capacitor } from '@capacitor/core';

/** API origin: same origin on the web, the deployed Worker inside Capacitor. */
export const API_ORIGIN = Capacitor.isNativePlatform() ? 'https://kawaraban.onara.boo' : '';
/** Resource indicator the Worker checks as the token audience. */
export const API_RESOURCE = 'https://kawaraban.onara.boo/api';
export const ISSUER = import.meta.env.VITE_ZEROWORD_ISSUER ?? '';
export const CLIENT_ID = Capacitor.isNativePlatform()
  ? (import.meta.env.VITE_NATIVE_CLIENT_ID ?? '')
  : (import.meta.env.VITE_WEB_CLIENT_ID ?? '');
export const REDIRECT_URI = Capacitor.isNativePlatform()
  ? 'com.takumi3488.kawaraban://oauth/callback'
  : `${window.location.origin}/callback`;
