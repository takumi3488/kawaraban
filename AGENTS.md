# kawaraban

## GitHub Actions

- Workflows live in `.github/workflows/`. Lint workflow changes with [`actionlint`](https://github.com/rhysd/actionlint) when it is installed. In private repositories, `.github/actionlint.yaml` declares the self-hosted ARC runner label (`arc-runner-*`) used by `runs-on`; keep the two in sync instead of switching `runs-on` to a hosted label.
- Follow the `github-actions-hardening` skill when writing or reviewing workflows: keep `permissions:` minimal and pass untrusted `${{ github.event.* }}` values through `env:` instead of interpolating them into `run:`.
- Inspect CI from the terminal with `gh pr checks`, or find a run with `gh run list` and read its failures with `gh run view <run-id> --log-failed` (the run ID is required outside an interactive terminal).
- GitHub docs index for agents: https://docs.github.com/llms.txt

## Ionic React + Capacitor

This project uses Ionic React, TypeScript, Vite, and Capacitor. Keep the web layer platform-independent; put native-specific behavior behind a small adapter so it can be mocked in web tests.

### Web development and browser checks

- Install dependencies with `bun install`; use Bun and keep `bun.lock` committed.
- Run `bun run dev --host 127.0.0.1`. The local preview URL is `http://127.0.0.1:5173/`.
- Use [Playwright CLI](https://github.com/microsoft/playwright-cli) for interactive checks (not a browser MCP). Install `@playwright/cli@0.1.24` with `bun add --global @playwright/cli@0.1.24`; use `playwright-cli install-browser` if a browser is missing. Run `playwright-cli open http://127.0.0.1:5173/ --mobile`, `playwright-cli snapshot`, `playwright-cli screenshot --filename=ionic-home.png`, and `playwright-cli console error`. Inspect the screenshot and console output, then `playwright-cli close`.
- Run `bun run test:unit` (`bun test`, configured in `bunfig.toml`) for web unit tests, `bun run lint` for `bun lint` and `bun fmt --check`, and `bun run build` (`bun check` and Vite) for the production web build. CI runs these web checks only; it does not build native projects.
- Mock native-only Capacitor plugins in unit and browser tests. A browser run cannot validate native APIs, OS permissions, lifecycle behavior, or native packaging.

### Capacitor platforms and final checks

The web build output is `dist` (`webDir` in `capacitor.config.ts`). Use native packages whose major version matches the installed `@capacitor/core`. After installing the required platform toolchains, add native platforms once:

```sh
bun add @capacitor/ios @capacitor/android
bun run build
bunx cap add ios
bunx cap add android
bunx cap sync
```

After web changes, run `bun run build && bunx cap sync`. Open projects with `bunx cap open ios` (Xcode on macOS) or `bunx cap open android` (Android Studio), then run `bunx cap run ios` or `bunx cap run android` on the relevant simulator/emulator or device. Native builds and device checks are the final verification for native plugin behavior, permissions, and platform integration; do not infer them from web tests.

### Bundled Capacitor Skills

The official skills under `.claude/skills/` are pinned to `ionic-team/capacitor-skills@1329ecd80621c4aeca37858f4af7071d1ecfeac2`. Use `capacitor-plugin-generator` for native plugin work, `cordova-plugin-migrator` for Cordova plugin migrations, `capacitor-uiscene-migrator` for its documented iOS UIScene migration scope, and `build-actions-generator` only for OutSystems Developer Cloud build actions.

## kawaraban

- `worker/` is a separate package with its own `bun.lock` (Hono on Cloudflare Workers, D1, Queues). Check it with `bun run --cwd worker typecheck` and `bun run --cwd worker test` (Vitest in workerd with a local D1; build the web app first because the Worker serves `dist/`). Do not edit `worker/src/worker-configuration.d.ts`; regenerate it with `bun run --cwd worker types`.
- Schema changes are new files in `worker/migrations/`; never edit an applied migration.
- `spec/kawaraban.qnt` models subscription, fetching (Cron → Queue → claim), read state, and sync. Update it with behavior changes and run `bun run test:quint`.
- UI rule: no modal UI (no alerts, action sheets, popovers, toasts, or modals). Show results and errors inline; replace confirmations with an inline undo.
- Sync only from the list and feed screens. Read state changes are operations (`recordReads`) that the next sync sends; never write server read state directly from the client.
- Feed HTML is untrusted. Render it only through DOMPurify (`ArticlePage`).

## Agent skills

Pinned copies in `.claude/skills/` (read by Claude Code and OMP):

- `github-actions-hardening` (`github/awesome-copilot@227949a7542a55d2155c00e7cdb998d9a0fee4f3`)
- `build-actions-generator` (`ionic-team/capacitor-skills@1329ecd80621c4aeca37858f4af7071d1ecfeac2`)
- `capacitor-plugin-generator` (`ionic-team/capacitor-skills@1329ecd80621c4aeca37858f4af7071d1ecfeac2`)
- `capacitor-uiscene-migrator` (`ionic-team/capacitor-skills@1329ecd80621c4aeca37858f4af7071d1ecfeac2`)
- `cordova-plugin-migrator` (`ionic-team/capacitor-skills@1329ecd80621c4aeca37858f4af7071d1ecfeac2`)
