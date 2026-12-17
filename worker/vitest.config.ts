import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => ({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.toml' },
      miniflare: {
        bindings: {
          ZEROWORD_ISSUER: 'https://issuer.test/e/env_test',
          WEB_CLIENT_ID: 'cli_web',
          NATIVE_CLIENT_ID: 'cli_native',
          ALLOWED_SUBJECTS: 'user-1,user-2',
          TEST_MIGRATIONS: await readD1Migrations('./migrations'),
        },
      },
    }),
  ],
}));
