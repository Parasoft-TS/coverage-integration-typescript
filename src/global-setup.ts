import type { FullConfig } from '@playwright/test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoverageApiClient } from './client.js';
import { loadSettings } from './settings.js';
import { createCoverageLogger } from './logging.js';

/**
 * Starts one coverage session for a Playwright invocation.
 *
 * @param config - Resolved Playwright configuration used to validate worker mode.
 * @returns Async teardown that stops the session and optionally publishes results.
 * @throws If settings, worker mode, session startup, or teardown operations fail.
 */
export default async function globalSetup(config: FullConfig): Promise<() => Promise<void>> {
  const settings = loadSettings(process.env.PARASOFT_COVERAGE_SETTINGS);
  if (!settings.parallel && config.workers > 1) {
    throw new Error('Serial coverage requires workers: 1. Enable parallel.test.enabled only with CTP 2026.2+ and compatible multi-user agents.');
  }
  if (process.env.PARASOFT_COVERAGE_PUBLISH !== undefined) {
    throw new Error('PARASOFT_COVERAGE_PUBLISH is no longer supported. Use parasoft.coverage.integration.dtp.publish in the properties file.');
  }
  const client = new CoverageApiClient(settings);
  const logger = createCoverageLogger();
  const stateDirectory = mkdtempSync(join(tmpdir(), 'parasoft-coverage-'));
  try {
    process.env.PARASOFT_COVERAGE_SESSION_ID = await client.startSession();
    process.env.PARASOFT_COVERAGE_STATE_DIRECTORY = stateDirectory;
  } catch (error) {
    rmSync(stateDirectory, { recursive: true, force: true });
    throw error;
  }
  return async () => {
    try {
      await client.stopSession();
      if (existsSync(join(stateDirectory, 'coverage-failed'))) {
        logger.error('Automatic publication blocked because a worker reported a coverage integration failure');
        throw new Error('A worker reported a coverage integration failure; automatic publication was blocked. Inspect CTP before publishing manually.');
      }
      await client.publishResults({ testConfig: process.env.PARASOFT_COVERAGE_TEST_CONFIG });
    } finally {
      delete process.env.PARASOFT_COVERAGE_SESSION_ID;
      delete process.env.PARASOFT_COVERAGE_STATE_DIRECTORY;
      rmSync(stateDirectory, { recursive: true, force: true });
    }
  };
}