import { App } from '@capacitor/app';
import { Browser } from '@capacitor/browser';
import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';

import { API_RESOURCE, CLIENT_ID, ISSUER, REDIRECT_URI } from './config';

// Zeroword public client (web_spa / react_native) with PKCE. Tokens live in Capacitor
// Preferences: localStorage on the web, UserDefaults / SharedPreferences on native.
interface Tokens {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
}

const TOKENS_KEY = 'kawaraban.tokens';
const PENDING_KEY = 'kawaraban.login';
const native = Capacitor.isNativePlatform();

export class AuthError extends Error {}

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
const randomToken = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

async function readJson<T>(key: string): Promise<T | null> {
  const { value } = await Preferences.get({ key });
  return value ? (JSON.parse(value) as T) : null;
}

/** Opens Hosted Login: a full redirect on the web, the system browser on native. */
export async function startLogin(): Promise<void> {
  const verifier = randomToken();
  const state = randomToken();
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  await Preferences.set({ key: PENDING_KEY, value: JSON.stringify({ verifier, state }) });
  const url = new URL(`${ISSUER}/oauth2/authorize`);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope: 'openid offline_access',
    state,
    nonce: randomToken(),
    code_challenge: base64url(new Uint8Array(digest)),
    code_challenge_method: 'S256',
    resource: API_RESOURCE,
  }).toString();
  if (native) await Browser.open({ url: url.href });
  else window.location.assign(url.href);
}

interface TokenResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  error?: unknown;
}

/** Form POST to the issuer. Native requests use CapacitorHttp: the native client has no browser origin for CORS. */
async function postForm(path: string, form: Record<string, string>): Promise<{ status: number; data: TokenResponse }> {
  const url = `${ISSUER}${path}`;
  const headers = { 'content-type': 'application/x-www-form-urlencoded' };
  if (native) return CapacitorHttp.post({ url, headers, data: form });
  const response = await fetch(url, { method: 'POST', headers, body: new URLSearchParams(form) });
  return { status: response.status, data: await response.json().catch(() => ({})) };
}

async function tokenRequest(form: Record<string, string>): Promise<Tokens> {
  const { status, data } = await postForm('/oauth2/token', form);
  if (status !== 200 || typeof data?.access_token !== 'string') {
    throw new AuthError(typeof data?.error === 'string' ? data.error : `token endpoint returned ${status}`);
  }
  const tokens: Tokens = {
    accessToken: data.access_token,
    refreshToken: typeof data.refresh_token === 'string' ? data.refresh_token : null,
    expiresAt: Date.now() + Number(data.expires_in ?? 300) * 1000,
  };
  await Preferences.set({ key: TOKENS_KEY, value: JSON.stringify(tokens) });
  return tokens;
}

/** Exchanges the authorization code from the callback URL. */
export async function completeLogin(callbackUrl: string): Promise<void> {
  const params = new URL(callbackUrl).searchParams;
  const pending = await readJson<{ verifier: string; state: string }>(PENDING_KEY);
  await Preferences.remove({ key: PENDING_KEY });
  if (params.get('error')) throw new AuthError(params.get('error') ?? 'login failed');
  const code = params.get('code');
  if (!pending || !code || params.get('state') !== pending.state) throw new AuthError('login state mismatch');
  await tokenRequest({
    grant_type: 'authorization_code',
    code,
    redirect_uri: REDIRECT_URI,
    code_verifier: pending.verifier,
    client_id: CLIENT_ID,
  });
}

let refreshing: Promise<Tokens | null> | null = null;

/** A valid access token, refreshed when it is about to expire; null when signed out. */
export async function accessToken(): Promise<string | null> {
  const tokens = await readJson<Tokens>(TOKENS_KEY);
  if (!tokens) return null;
  if (tokens.expiresAt - 30_000 > Date.now()) return tokens.accessToken;
  if (!tokens.refreshToken) {
    await Preferences.remove({ key: TOKENS_KEY });
    return null;
  }
  const refreshToken = tokens.refreshToken;
  // Single flight: Zeroword rotates refresh tokens, so two parallel refreshes would race.
  refreshing ??= tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: CLIENT_ID })
    .catch(async (error) => {
      // A rejected grant ends the session; a network failure keeps it for the next attempt.
      if (error instanceof AuthError) await Preferences.remove({ key: TOKENS_KEY });
      return null;
    })
    .finally(() => {
      refreshing = null;
    });
  return (await refreshing)?.accessToken ?? null;
}

export async function isSignedIn(): Promise<boolean> {
  return (await readJson<Tokens>(TOKENS_KEY)) !== null;
}

export async function signOut(): Promise<void> {
  const tokens = await readJson<Tokens>(TOKENS_KEY);
  await Preferences.remove({ key: TOKENS_KEY });
  if (tokens?.refreshToken) {
    await postForm('/oauth2/revoke', { token: tokens.refreshToken, token_type_hint: 'refresh_token' }).catch(
      () => undefined,
    );
  }
}

/** Native: completes the login when the custom-scheme callback opens the app. */
export function listenForNativeCallback(onSignedIn: () => void, onError: (message: string) => void): () => void {
  if (!native) return () => undefined;
  const handle = App.addListener('appUrlOpen', ({ url }) => {
    if (!url.startsWith(REDIRECT_URI)) return;
    void Browser.close()
      .catch(() => undefined)
      .then(() => completeLogin(url))
      .then(onSignedIn, (error: unknown) => onError(error instanceof Error ? error.message : String(error)));
  });
  return () => void handle.then((listener) => listener.remove());
}
