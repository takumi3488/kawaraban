# kawaraban

An RSS reader for the web and mobile. Subscribe to feeds, read new entries, and keep subscriptions and read/unread state in sync between the browser and the phone.

- **Web**: <https://kawaraban.onara.boo>
- **Mobile**: the same web build wrapped with Capacitor (iOS project in `ios/`)

## Architecture

| Part | What it does |
| --- | --- |
| `worker/` | Cloudflare Worker (Hono). `/api/*` plus the web build as static assets |
| D1 `kawaraban` | Feeds, entries, subscriptions, and a last-writer-wins read register per user and entry |
| Cron Trigger `*/5 * * * *` | Queues feeds whose next fetch time has come |
| Queue `kawaraban-fetch` | Consumer claims the feed in D1, then does a conditional GET |
| `src/` | Ionic React app (list, article, and feed screens; no modal UI) |
| Zeroword | Sign-in (public clients with PKCE); the Worker verifies `at+jwt` access tokens |
| `spec/kawaraban.qnt` | Quint model of subscription, fetching, read state, and sync |

### Fetching politely

- `If-None-Match` / `If-Modified-Since` from the stored `ETag` / `Last-Modified`.
- At least 15 minutes between fetches of a feed; 60 minutes by default, halved after new items and stretched by 1.5× without them, up to a day. `Retry-After`, `Cache-Control: max-age`, and RSS `<ttl>` push the next fetch further out.
- Queue delivery is at least once. The consumer only fetches after an `UPDATE … WHERE next_fetch_at <= now` succeeds, so duplicate messages never fetch twice, and the consumer runs one batch at a time.
- 410 stops a feed; three parse failures stop it; transport errors back off up to a day. Subscribing again restarts a stopped feed.
- Permanent redirects (301/308) update the stored URL.

### Sync

- Every change a device must see (subscription, new entry, read state) takes the next value of a global counter. `GET /api/sync?since=<rev>` returns what changed after `rev`, in pages pinned to the first page's head.
- Devices send read/unread operations `(device, n, entry, read, t)` to `POST /api/reads`. Per entry, the operation with the largest `(t, device, n)` wins, so retries and late arrivals are harmless. Clocks more than five minutes ahead are clamped.
- "Mark all as read" sends one operation per entry the screen shows, so entries that arrive later stay unread.
- The app syncs only from the list and feed screens; an open article never changes under the reader.

## Development

Requires Bun 1.5 or later and Node.js 22.12 or later (Vite, Wrangler, and the Worker tests run on Node.js).

```sh
bun install
bun install --cwd worker
bun run lint                # bun lint, bun check for e2e/, bun fmt --check
bun run test:unit           # bun test
bun run build               # bun check, then Vite; the Worker serves dist/
bun run --cwd worker test   # Worker tests in workerd with a local D1 (Vitest)
bun run test:quint
```

Run the Worker locally with `bun run --cwd worker dev` after `bunx wrangler d1 migrations apply DB --local` in `worker/`.

## iOS

```sh
bun run build && bunx cap sync ios
bunx cap run ios
```

Sign-in opens the system browser and returns through `com.takumi3488.kawaraban://oauth/callback`. Tokens are kept with `@capacitor/preferences` (UserDefaults on iOS), not the Keychain.

Android is not set up yet. `bunx cap add android` creates it from the same web build; the OAuth callback then needs an intent filter for the scheme above.

## Deployment

Infrastructure is managed in Terraform (`takumi3488-private/terraforms`): D1, the queues, the CI API token, the custom domain, and the Zeroword project and clients. Pushing to `main` runs `.github/workflows/deploy.yml`, which applies D1 migrations and runs `wrangler deploy`.

- Repository secrets: `CLOUDFLARE_API_TOKEN` (`kawaraban-production-ci`), `CLOUDFLARE_ACCOUNT_ID`.
- Repository variable: `KAWARABAN_ALLOWED_SUBJECTS`, the comma-separated Zeroword subjects allowed to use the API. A subject outside the list gets `403` with its own `sub`, which is how the first value is found.
- Public Zeroword values live in `.env.production` (web build) and `worker/wrangler.toml`.

## Cost

The Cloudflare account is already on Workers Paid. For one user with about 100 feeds, kawaraban uses well under 1% of the included Workers requests, CPU time, D1 rows and storage, and about 22% of the 1M included Queue operations (shared with the account's other queues; beyond that, $0.40 per million). Static assets, Cron Triggers, and custom domains are free.
