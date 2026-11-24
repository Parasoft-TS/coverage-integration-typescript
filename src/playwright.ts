import { join, relative } from 'node:path';
import { writeFileSync } from 'node:fs';
import { test as base, expect, mergeTests } from '@playwright/test';
import type { Route, TestType } from '@playwright/test';
import { CoverageApiClient } from './client.js';
import type { CoverageTestContext } from './client.js';
import { loadSettings } from './settings.js';

export { expect };

function recordCoverageFailure(): void {
  const directory = process.env.PARASOFT_COVERAGE_STATE_DIRECTORY;
  if (!directory) throw new Error('Coverage run state is unavailable; inspect CTP before publishing.');
  try {
    writeFileSync(join(directory, 'coverage-failed'), '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw new Error('Unable to record coverage integration failure; inspect CTP before publishing.');
    }
  }
}

/**
 * Preserves unrelated baggage while replacing coverage correlation members.
 *
 * @param existing - Existing request baggage, if present.
 * @param coverage - Current test's baggage returned by CTP.
 * @returns Combined HTTP Baggage header value.
 */
export function mergeBaggage(existing: string | undefined, coverage: string): string {
  const additions = coverage.split(',').map(member => member.trim()).filter(Boolean);
  const keys = new Set(additions.map(member => member.split('=')[0].trim()));
  keys.add('test-operator-id');
  const retained = (existing ?? '').split(',').map(member => member.trim())
    .filter(member => member && member.split('=')[0].trim().toLowerCase() !== 'test-operator-id'
      && !keys.has(member.split('=')[0].trim()));
  return [...retained, ...additions].join(', ');
}

function canonicalPathname(url: URL): string | undefined {
  let pathname = url.pathname;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return undefined;
    }
    if (/[\x00-\x1f\x7f\\]/.test(decoded)) return undefined;
    if (decoded === pathname || !/%[0-9a-f]{2}/i.test(decoded)) {
      const canonical = new URL(url.origin);
      canonical.pathname = decoded;
      return canonical.pathname;
    }
    pathname = decoded;
  }
  return undefined;
}

function matchesApplicationPath(requestPath: string, targetPath: string): boolean {
  const lastSegment = targetPath.slice(targetPath.lastIndexOf('/') + 1);
  const directory = targetPath.endsWith('/') ? targetPath
    : lastSegment.includes('.') ? targetPath.slice(0, targetPath.lastIndexOf('/') + 1)
    : `${targetPath}/`;
  return requestPath === targetPath || requestPath.startsWith(directory);
}

/**
 * Checks whether a request belongs to the configured application scope.
 *
 * @param requestURL - Absolute URL of the browser request.
 * @param baseURL - Application starting page or directory URL.
 * @returns Whether the origin and application context path match.
 * @throws If either URL is invalid.
 */
export function isCoverageTarget(requestURL: string, baseURL: string): boolean {
  const request = new URL(requestURL);
  const target = new URL(baseURL);
  if (request.origin !== target.origin || !matchesApplicationPath(request.pathname, target.pathname)) return false;
  const requestPath = canonicalPathname(request);
  const targetPath = canonicalPathname(target);
  return requestPath !== undefined && targetPath !== undefined && matchesApplicationPath(requestPath, targetPath);
}

/**
 * Playwright Test fixtures that manage per-test coverage and browser correlation.
 *
 * Register the package's global setup and import this test instead of the base
 * Playwright test. Use PlaywrightCoverageIntegration.extend for existing fixtures.
 */
export const test = base.extend<{ coverageTest: CoverageTestContext }>({
  serviceWorkers: 'block',
  coverageTest: [async ({}, use, testInfo) => {
    const sessionId = process.env.PARASOFT_COVERAGE_SESSION_ID;
    if (!sessionId) throw new Error('Register coverage-integration-typescript/global-setup in the Playwright configuration.');
    const client = new CoverageApiClient(loadSettings(process.env.PARASOFT_COVERAGE_SETTINGS), { sessionId });
    const testName = relative(testInfo.config.rootDir, testInfo.file).replaceAll('\\', '/');
    const testCase = `${testInfo.project.name}: ${testInfo.titlePath.slice(1).join(' > ')} [repeat=${testInfo.repeatEachIndex},retry=${testInfo.retry}]`;
    let context: CoverageTestContext;
    try {
      context = await client.startTest(testName, testCase);
    } catch (error) {
      recordCoverageFailure();
      throw error;
    }
    try {
      await use(context);
    } finally {
      const status = testInfo.status;
      const result = status === 'passed' ? 'PASS' : status === 'failed' || status === 'timedOut' ? 'FAIL' : 'INCOMPLETE';
      try {
        await client.stopTest(context, result, result === 'PASS' ? undefined : `Playwright status: ${status}.`);
      } catch (error) {
        recordCoverageFailure();
        throw error;
      }
    }
  }, { auto: true }],
  context: async ({ context, coverageTest, baseURL }, use) => {
    if (!baseURL) throw new Error('Coverage browser tests require a configured Playwright baseURL.');
    const handler = async (route: Route) => {
      if (!coverageTest.baggage || !isCoverageTarget(route.request().url(), baseURL)) {
        await route.continue();
        return;
      }
      const headers = await route.request().allHeaders();
      headers.baggage = mergeBaggage(headers.baggage, coverageTest.baggage);
      const response = await route.fetch({ headers, maxRedirects: 0, maxRetries: 0 });
      await route.fulfill({ response });
    };
    await context.route('**/*', handler);
    try {
      await use(context);
    } finally {
      await context.unroute('**/*', handler);
    }
  },
  page: async ({ page, context, coverageTest, baseURL, browserName }, use) => {
    if (!coverageTest.baggage) {
      await use(page);
      return;
    }
    if (browserName !== 'chromium' || !baseURL) {
      recordCoverageFailure();
      throw new Error('Automatic multi-user page correlation requires Chromium and a configured baseURL.');
    }
    const session = await context.newCDPSession(page).catch(() => {
      recordCoverageFailure();
      throw new Error('Unable to initialize browser request correlation.');
    });
    const pending = new Set<Promise<void>>();
    let closing = false;
    let failed = false;
    const paused = (event: { requestId: string; request: { url: string; headers: Record<string, string> } }) => {
      const operation = (async () => {
        try {
          const entries = Object.entries(event.request.headers);
          const existing = entries.filter(([name]) => name.toLowerCase() === 'baggage').map(([, value]) => value).join(', ');
          const headers = entries.filter(([name]) => name.toLowerCase() !== 'baggage' && !name.startsWith(':'))
            .map(([name, value]) => ({ name, value }));
          const baggage = isCoverageTarget(event.request.url, baseURL)
            ? mergeBaggage(existing, coverageTest.baggage!)
            : existing.split(',').map(member => member.trim())
              .filter(member => member && member.split('=')[0].trim().toLowerCase() !== 'test-operator-id').join(', ');
          if (baggage) headers.push({ name: 'Baggage', value: baggage });
          await session.send('Fetch.continueRequest', { requestId: event.requestId, headers });
        } catch {
          if (!closing) {
            failed = true;
            await session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'Aborted' }).catch(() => undefined);
          }
        }
      })();
      pending.add(operation);
      void operation.then(() => pending.delete(operation));
    };
    session.on('Fetch.requestPaused', paused);
    try {
      await session.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
      await use(page);
    } catch {
      recordCoverageFailure();
      throw new Error('Browser request correlation did not complete successfully.');
    } finally {
      closing = true;
      session.off('Fetch.requestPaused', paused);
      await session.send('Fetch.disable').catch(() => undefined);
      await Promise.all(pending);
      await session.detach().catch(() => undefined);
    }
    if (failed) {
      recordCoverageFailure();
      throw new Error('Browser request correlation failed; automatic publication was blocked.');
    }
  },
});

/**
 * Browser-test integration counterpart of the Java PlaywrightCoverageIntegration.
 *
 * Playwright Test uses composed fixtures rather than Java browser-option helpers
 * to bind asynchronous coverage lifecycle to each test attempt.
 */
export class PlaywrightCoverageIntegration {
  /**
   * Adds coverage fixtures to a project's existing Playwright test type.
   *
   * @param projectTest - Existing test export with the project's custom fixtures.
   * @returns A test export retaining project fixtures and adding coverage support.
   */
  static extend<TestArgs extends object, WorkerArgs extends object>(projectTest: TestType<TestArgs, WorkerArgs>) {
    return mergeTests(projectTest, test);
  }
}