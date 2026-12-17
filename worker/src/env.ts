export interface Env {
  DB: D1Database;
  FETCH_QUEUE: Queue<FetchMessage>;
  API_AUDIENCE: string;
  ZEROWORD_ISSUER: string;
  WEB_CLIENT_ID: string;
  NATIVE_CLIENT_ID: string;
  ALLOWED_SUBJECTS: string;
}

export interface FetchMessage {
  feedId: number;
}
