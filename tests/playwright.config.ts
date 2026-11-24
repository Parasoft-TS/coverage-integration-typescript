import { defineConfig } from '@playwright/test';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  testDir: '.',
  testMatch: 'browser-fixture.spec.ts',
  fullyParallel: true,
  workers: Number(process.env.FIXTURE_WORKERS ?? '1'),
  retries: 0,
  timeout: 15_000,
  reporter: 'list',
  outputDir: process.env.FIXTURE_OUTPUT_DIR,
  globalSetup: fileURLToPath(import.meta.resolve('coverage-integration-typescript/global-setup')),
  use: {
    channel: process.env.FIXTURE_BROWSER_CHANNEL,
    baseURL: process.env.FIXTURE_BASE_URL,
    extraHTTPHeaders: { Baggage: 'trace=fixture' },
  },
});