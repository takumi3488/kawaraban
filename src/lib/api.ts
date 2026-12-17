import { accessToken } from './auth';
import { API_ORIGIN } from './config';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: { error?: string; sub?: string; detail?: string },
  ) {
    super(body.error ?? `HTTP ${status}`);
  }
}

/** Human-readable message for an API failure, shown inline. */
export function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.body.error === 'subject_not_allowed')
      return `このアカウントは許可されていません（sub: ${error.body.sub}）`;
    if (error.status === 401) return 'サインインし直してください';
    return `サーバーエラー: ${error.body.error ?? error.status}`;
  }
  return navigator.onLine ? `通信エラー: ${String(error)}` : 'オフラインです';
}

/** Authenticated call to the Worker API. JSON bodies come back parsed, other bodies as text. */
export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = await accessToken();
  if (!token) throw new ApiError(401, { error: 'signed_out' });
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${token}`);
  if (typeof init.body === 'string' && !headers.has('content-type')) headers.set('content-type', 'application/json');
  const response = await fetch(`${API_ORIGIN}/api${path}`, { ...init, headers });
  const isJson = response.headers.get('content-type')?.includes('application/json');
  if (!response.ok) throw new ApiError(response.status, isJson ? await response.json() : {});
  if (response.status === 204) return undefined as T;
  return (isJson ? await response.json() : await response.text()) as T;
}
