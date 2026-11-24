import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  workers: 1,
  globalSetup: fileURLToPath(
    import.meta.resolve('coverage-integration-typescript/global-setup'),
  ),
  use: {
    baseURL: process.env.BASE_URL ?? 'http://localhost:8080',
  },
});