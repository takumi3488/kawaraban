import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { Env } from './env';

export class HttpError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 422,
    readonly code: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(code);
  }
}

// One JWKS cache per isolate; jose refetches on an unknown kid (with its own cooldown).
let keySet: { issuer: string; keys: JWTVerifyGetKey } | undefined;

/** Verifies a Zeroword access token (ES256 at+jwt) for this API and returns its subject. */
export async function authenticate(request: Request, env: Env): Promise<string> {
  const token = request.headers.get('authorization')?.match(/^Bearer ([A-Za-z0-9_.-]+)$/i)?.[1];
  if (!token) throw new HttpError(401, 'authentication_required');
  if (keySet?.issuer !== env.ZEROWORD_ISSUER) {
    keySet = {
      issuer: env.ZEROWORD_ISSUER,
      keys: createRemoteJWKSet(new URL(`${env.ZEROWORD_ISSUER}/oauth2/jwks`)),
    };
  }
  const verified = await jwtVerify(token, keySet.keys, {
    issuer: env.ZEROWORD_ISSUER,
    audience: env.API_AUDIENCE,
    typ: 'at+jwt',
    algorithms: ['ES256'],
    requiredClaims: ['exp', 'sub', 'client_id'],
    clockTolerance: 30,
  }).catch(() => null);
  const clientId = verified?.payload.client_id;
  const sub = verified?.payload.sub;
  if (!sub || (clientId !== env.WEB_CLIENT_ID && clientId !== env.NATIVE_CLIENT_ID)) {
    throw new HttpError(401, 'invalid_token');
  }
  const allowed = env.ALLOWED_SUBJECTS.split(',').map((value) => value.trim());
  // The subject is echoed so the owner can add it to ALLOWED_SUBJECTS after the first sign-in.
  if (!allowed.includes(sub)) throw new HttpError(403, 'subject_not_allowed', { sub });
  return sub;
}
