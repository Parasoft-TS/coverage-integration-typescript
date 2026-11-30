import { randomUUID } from 'node:crypto';
import { transcode } from 'node:buffer';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { loadSettings, validateSettings } from './settings.js';
import type { CoverageIntegrationSettings } from './settings.js';
import { createCoverageLogger } from './logging.js';
import type { CoverageLogLevel, CoverageLogSink } from './logging.js';

/** Test outcome reported to CTP, matching the Java CoverageTestResult values. */
export type CoverageTestResult = 'PASS' | 'FAIL' | 'INCOMPLETE';
/** Coverage analysis category, matching the Java AnalysisType values. */
export type AnalysisType = 'FUNCTIONAL_TEST' | 'MANUAL_TEST' | 'UNIT_TEST' | 'OTHER';

/**
 * Correlation context returned by the CTP test-start operation.
 *
 * Keep this context with the test attempt and pass it unchanged to stopTest.
 */
export interface CoverageTestContext {
  /** Test identifier, usually the test file or suite name. */
  readonly test: string;
  /** Test-case identifier, including the project and attempt when using Playwright. */
  readonly testCase: string;
  /** Unique test-attempt identifier when parallel coverage is enabled. */
  readonly parallelId?: string;
  /** HTTP Baggage value to send only to the application under test. */
  readonly baggage?: string;
}

/** Optional metadata for publishing a finished coverage session through CTP. */
export interface PublishOptions {
  /** CTP test configuration; omitted to use the server's default. */
  testConfig?: string;
  /** Tool name recorded by CTP; defaults to Playwright TypeScript. */
  toolName?: string;
  /** Analysis category; defaults to FUNCTIONAL_TEST. */
  analysisType?: AnalysisType;
}

class CoverageRequestError extends Error {}

function isValidSessionId(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value !== value.trim() || value.length > 1024 || value === '.' || value === '..' || /[\x00-\x1f\x7f]/.test(value)) {
    return false;
  }
  try {
    encodeURIComponent(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * User-facing client for reporting coverage session and test lifecycle events.
 *
 * This is the TypeScript counterpart of the Java CoverageApiClient. Most users
 * should use the Playwright integration instead of managing lifecycle calls.
 * Operations are asynchronous and reject on API or correlation failures; failed
 * lifecycle requests are not automatically retried.
 */
export class CoverageApiClient {
  readonly #settings: CoverageIntegrationSettings;
  readonly #logger: ReturnType<typeof createCoverageLogger>;
  private readonly transport: (url: URL, options: RequestInit) => Promise<Response>;
  private readonly apiURL: string;
  private sessionId?: string;
  private sessionState: 'idle' | 'starting' | 'active' | 'stopping' | 'stopped' | 'unknown';
  private publicationState: 'idle' | 'publishing' | 'published' | 'unknown' = 'idle';
  private readonly tests = new Map<CoverageTestContext, 'active' | 'stopping' | 'unknown'>();
  private startingTests = 0;
  private uncertainTest = false;

  /**
   * Creates a client using resolved settings.
   *
   * @param settings - CTP connection, authentication, and coverage settings.
   * @param options - Optional transport or existing session for worker integration.
   */
  constructor(
    settings: CoverageIntegrationSettings,
    options: { fetch?: typeof fetch; sessionId?: string; logLevel?: CoverageLogLevel; logSink?: CoverageLogSink } = {},
  ) {
    this.#settings = validateSettings(settings);
    const secrets = [this.#settings.username, this.#settings.password, this.#settings.token]
      .filter((value): value is string => Boolean(value));
    const encodedSecrets = secrets.flatMap(value => {
      try {
        return [encodeURIComponent(value)];
      } catch {
        return [];
      }
    });
    const basicCredentials = transcode(Buffer.from(`${this.#settings.username ?? ''}:${this.#settings.password ?? ''}`, 'utf8'), 'utf8', 'latin1').toString('base64');
    this.#logger = createCoverageLogger({
      level: options.logLevel,
      sink: options.logSink,
      secrets: [...secrets, ...encodedSecrets, ...(this.#settings.username ? [basicCredentials] : [])],
    });
    if (options.sessionId !== undefined && !isValidSessionId(options.sessionId)) {
      throw new Error('Attached CTP session ID is invalid.');
    }
    this.sessionId = options.sessionId;
    this.sessionState = options.sessionId ? 'active' : 'idle';
    const base = this.#settings.ctpUrl.replace(/\/+$/, '');
    this.apiURL = (base.endsWith('/api') ? base : `${base}/api`) + `/v3/environments/${this.#settings.environmentId}`;
    const localTlsException = this.#settings.ignoreHttpsErrors === true && new URL(this.apiURL).protocol === 'https:';
    this.transport = options.fetch ?? (localTlsException ? this.requestWithUnverifiedCertificate.bind(this) : fetch);
    this.#logger.debug('Configured Parasoft coverage API client', {
      environment: this.#settings.environmentId,
      authentication: this.#settings.token ? 'bearer' : this.#settings.username ? 'basic' : 'none',
      parallel: this.#settings.parallel,
      publish: this.#settings.publishEnabled !== false,
    });
    if (!this.#settings.token && !this.#settings.username) {
      this.#logger.warn('No credentials configured for Parasoft coverage API client - requests will be unauthenticated');
    }
    if (localTlsException && !options.fetch) {
      process.emitWarning('CTP HTTPS certificate verification is disabled for this client. Use only for isolated local testing.', {
        code: 'PARASOFT_COVERAGE_INSECURE_TLS',
        type: 'SecurityWarning',
      });
    }
  }

  private async requestWithUnverifiedCertificate(url: URL, options: RequestInit): Promise<Response> {
    if (url.protocol !== 'https:' || url.origin !== new URL(this.apiURL).origin || options.redirect !== 'error') {
      throw new Error('The local CTP TLS exception is limited to its configured HTTPS origin without redirects.');
    }
    const body = options.body;
    if (body !== undefined && body !== null && typeof body !== 'string') {
      throw new Error('Unsupported CTP request body.');
    }
    const headers = new Headers(options.headers);
    headers.set('Accept-Encoding', 'identity');
    return new Promise<Response>((resolve, reject) => {
      const request = httpsRequest(url, {
        method: options.method,
        headers: Object.fromEntries(headers),
        rejectUnauthorized: false,
        agent: false,
        signal: options.signal ?? undefined,
      }, response => {
        try {
          const responseHeaders = new Headers();
          for (let index = 0; index < response.rawHeaders.length; index += 2) {
            responseHeaders.append(response.rawHeaders[index], response.rawHeaders[index + 1]);
          }
          const status = response.statusCode ?? 500;
          const emptyBody = [204, 205, 304].includes(status);
          if (emptyBody) response.resume();
          response.on('error', reject);
          resolve(new Response(emptyBody ? null : Readable.toWeb(response) as ReadableStream<Uint8Array>, {
            status,
            headers: responseHeaders,
          }));
        } catch (error) {
          response.destroy();
          reject(error);
        }
      });
      request.on('error', reject);
      request.on('upgrade', (_response, socket) => {
        socket.destroy();
        reject(new Error('CTP protocol upgrades are not supported.'));
      });
      request.end(body ?? undefined);
    });
  }

  /**
   * Creates a client from coverage-integration.properties.
   *
   * @param path - Properties file path; defaults to the working directory.
   * @returns A client configured with resolved environment-variable references.
   * @throws If the file cannot be read or its settings are invalid.
   */
  static createFromSettings(path?: string, options: { logLevel?: CoverageLogLevel; logSink?: CoverageLogSink } = {}): CoverageApiClient {
    return new CoverageApiClient(loadSettings(path), options);
  }

  private async request(
    path: string,
    method: 'GET' | 'POST',
    body?: object,
    query: Record<string, string | undefined> = {},
    timeoutMs = this.#settings.requestTimeoutMs,
  ): Promise<Record<string, unknown>> {
    if (this.apiURL.startsWith('https:') && process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
      throw new Error('CTP HTTPS requests refuse NODE_TLS_REJECT_UNAUTHORIZED=0; configure trusted certificates instead.');
    }
    const url = new URL(this.apiURL + path);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, value);
    }
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body) headers['Content-Type'] = 'application/json';
    if (this.#settings.token) {
      headers.Authorization = `Bearer ${this.#settings.token}`;
    } else if (this.#settings.username) {
      const credentials = transcode(Buffer.from(`${this.#settings.username}:${this.#settings.password ?? ''}`, 'utf8'), 'utf8', 'latin1');
      headers.Authorization = `Basic ${credentials.toString('base64')}`;
    }
    try {
      const operation = path.startsWith('/coverage/') ? '/coverage/{sessionId}' : path;
      this.#logger.debug('Sending CTP request', { method, operation });
      const response = await this.transport(url, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(Math.max(1, Math.ceil(timeoutMs))),
      });
      this.#logger.debug('Received CTP response', { method, operation, status: response.status });
      if (!response.ok) {
        await response.body?.cancel();
        throw new CoverageRequestError(`CTP ${method} request failed with HTTP ${response.status}.`);
      }
      if (response.status === 204) return {};
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      if (reader) {
        try {
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            size += chunk.value.byteLength;
            if (size > 1_048_576) throw new CoverageRequestError('CTP response exceeds the 1 MiB limit.');
            chunks.push(chunk.value);
          }
        } finally {
          await reader.cancel();
        }
      }
      if (size === 0) return {};
      if (!/^application\/(?:[a-z0-9!#$&^_.+-]+\+)?json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
        throw new CoverageRequestError('CTP returned an unexpected response content type.');
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
      } catch {
        throw new CoverageRequestError('CTP returned an invalid JSON response.');
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new CoverageRequestError('CTP returned an invalid response object.');
      }
      return parsed as Record<string, unknown>;
    } catch (error) {
      if (error instanceof CoverageRequestError) throw error;
      throw new Error('CTP request failed or timed out; verify connectivity, authentication, and trusted certificates.');
    }
  }

  /**
   * Starts a coverage session in the configured CTP environment.
   *
   * @returns The session identifier returned by CTP.
   * @throws If a session is already attached, the request fails, or no ID is returned.
   */
  async startSession(): Promise<string> {
    if (this.sessionState !== 'idle') throw new Error('A coverage session is already attached, starting, or unconfirmed.');
    this.sessionState = 'starting';
    this.#logger.info('Starting Parasoft coverage session', { environment: this.#settings.environmentId, userId: this.#settings.userId });
    try {
      const status = await this.request('/agents/session/start', 'POST', { userId: this.#settings.userId });
      if (!isValidSessionId(status.session)) {
        throw new Error('CTP did not return a valid coverage session ID.');
      }
      this.sessionId = status.session;
      this.sessionState = 'active';
      this.#logger.debug('Started Parasoft coverage session', { environment: this.#settings.environmentId });
      return status.session;
    } catch (error) {
      this.sessionState = 'unknown';
      this.#logger.error('Failed to start Parasoft session; verify CTP connectivity, authentication and TLS configuration');
      throw error;
    }
  }

  /**
   * Starts coverage tracking for a test attempt.
   *
   * @param test - Test identifier, usually the suite or test file name.
   * @param testCase - Test-case identifier, unique for this execution attempt.
   * @returns The context used to correlate application requests and stop the test.
   * @throws If no session is active, CTP fails, or parallel correlation is invalid.
   */
  async startTest(test: string, testCase: string): Promise<CoverageTestContext> {
    if (this.sessionState !== 'active' || this.uncertainTest) throw new Error('An active coverage session with confirmed test state is required.');
    if ([test, testCase].some(value => typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value))) {
      throw new Error('Coverage test identifiers must be nonempty strings without control characters, up to 4096 characters.');
    }
    if (!this.#settings.parallel && (this.tests.size || this.startingTests)) throw new Error('Serial coverage cannot run overlapping tests.');
    const parallelId = this.#settings.parallel ? randomUUID() : undefined;
    this.#logger.debug('Starting Parasoft coverage test', { test, testCase, parallelId });
    this.startingTests += 1;
    let status: Record<string, unknown>;
    try {
      status = await this.request('/agents/test/start', 'POST', {
        userId: this.#settings.userId, parallelId, test, testCase,
      });
    } catch (error) {
      this.uncertainTest = true;
      this.#logger.error('Failed to start Parasoft test', { test, testCase });
      throw error;
    } finally {
      this.startingTests -= 1;
    }
    const rawBaggage = status.baggage;
    const returnedBaggage = typeof rawBaggage === 'string' ? rawBaggage.trim() : '';
    const context: CoverageTestContext = Object.freeze({
      test, testCase, parallelId,
      baggage: returnedBaggage || (this.#settings.userId ? `test-operator-id=${this.#settings.userId}` : undefined),
    });
    this.tests.set(context, 'active');
    if ((rawBaggage !== undefined && rawBaggage !== null && typeof rawBaggage !== 'string')
      || (typeof rawBaggage === 'string' && (rawBaggage.length > 8192 || /[^\x20-\x7e]/.test(rawBaggage)))) {
      this.#logger.error('CTP returned an invalid coverage correlation header');
      await this.stopTest(context, 'INCOMPLETE', 'Invalid correlation header returned by CTP.');
      throw new Error('CTP returned an invalid Baggage header.');
    }
    if (this.#settings.parallel && !returnedBaggage) {
      this.#logger.warn('CTP did not return parallel test correlation; compatible CTP and multi-user agents are required');
      await this.stopTest(context, 'INCOMPLETE', 'Parallel correlation unavailable.');
      throw new Error('CTP did not return Baggage for parallel coverage; use CTP 2026.2+ with compatible multi-user agents.');
    }
    const operatorMembers = returnedBaggage.split(',')
      .map(member => member.trim().split(';')[0].trim())
      .filter(member => /^test-operator-id(?:\s*=|$)/i.test(member));
    const expectedOperator = this.#settings.userId
      ? `test-operator-id=${this.#settings.userId}${parallelId ? '+' + parallelId : ''}`
      : undefined;
    if (returnedBaggage && (expectedOperator
      ? operatorMembers.length !== 1 || operatorMembers[0] !== expectedOperator
      : operatorMembers.length !== 0)) {
      this.#logger.error('CTP coverage correlation did not match the requested test');
      await this.stopTest(context, 'INCOMPLETE', 'Coverage correlation did not match the requested test.');
      throw new Error('CTP Baggage does not identify the requested coverage test.');
    }
    this.#logger.debug('Started Parasoft coverage test', { test, testCase, parallelId });
    return context;
  }

  /**
   * Stops coverage tracking and records the result for a started test.
   *
   * @param context - Context returned by startTest, including the test identifiers.
   * @param result - Actual outcome of this test attempt.
   * @param message - Optional non-sensitive result summary.
   * @throws If no session is active or the CTP request fails.
   */
  async stopTest(context: CoverageTestContext, result: CoverageTestResult, message?: string): Promise<void> {
    if (this.sessionState !== 'active') throw new Error('An active coverage session is required.');
    if (this.tests.get(context) !== 'active') throw new Error('Coverage test context is foreign, already stopped, or unconfirmed.');
    if (!['PASS', 'FAIL', 'INCOMPLETE'].includes(result)) throw new Error('Coverage test result is invalid.');
    if (message !== undefined && (typeof message !== 'string' || message.length > 8192)) throw new Error('Coverage test message exceeds the supported limit.');
    this.tests.set(context, 'stopping');
    this.#logger.debug('Stopping Parasoft coverage test', { test: context.test, testCase: context.testCase, result });
    try {
      await this.request('/agents/test/stop', 'POST', {
        userId: this.#settings.userId,
        parallelId: context.parallelId,
        test: context.test,
        testCase: context.testCase,
        result,
        message,
      });
      this.tests.delete(context);
      this.#logger.debug('Stopped Parasoft coverage test', { test: context.test, testCase: context.testCase, result });
    } catch (error) {
      this.tests.set(context, 'unknown');
      this.uncertainTest = true;
      this.#logger.error('Failed to stop Parasoft test', { test: context.test, testCase: context.testCase });
      throw error;
    }
  }

  /**
   * Stops the current coverage session after all started tests have finished.
   *
   * @throws If no session is active or the CTP request fails.
   */
  async stopSession(): Promise<void> {
    if (this.sessionState !== 'active') throw new Error('An active coverage session is required.');
    if (this.startingTests || [...this.tests.values()].some(state => state !== 'unknown')) throw new Error('Finish active tests before stopping the coverage session.');
    this.sessionState = 'stopping';
    this.#logger.info('Stopping Parasoft coverage session', { environment: this.#settings.environmentId });
    try {
      await this.request('/agents/session/stop', 'POST', { userId: this.#settings.userId });
      this.sessionState = 'stopped';
      this.#logger.debug('Stopped Parasoft coverage session', { environment: this.#settings.environmentId });
    } catch (error) {
      this.sessionState = 'unknown';
      this.#logger.error('Failed to stop Parasoft session');
      throw error;
    }
  }

  /**
   * Publishes results for this client's stopped session through CTP to DTP.
   *
   * @param options - Optional test configuration, tool name, and analysis category.
  * @returns Resolves after CTP reports PUBLISHED, or immediately if publication is disabled.
   * @throws If the session is not stopped, CTP reports an error, or polling times out.
   */
  async publishResults(options: PublishOptions = {}): Promise<void> {
    if (this.#settings.publishEnabled === false) {
      this.#logger.info('Publishing coverage and test results to DTP is disabled; skipping publication.');
      return;
    }
    if (!this.sessionId || this.sessionState !== 'stopped') throw new Error('Stop the coverage session before publishing.');
    if (this.uncertainTest) {
      this.#logger.error('Automatic publication blocked because coverage test state is unconfirmed');
      throw new Error('Coverage test state is unconfirmed; inspect CTP before publishing.');
    }
    if (this.publicationState !== 'idle') throw new Error('Coverage publication was already requested or is unconfirmed.');
    if (options.analysisType !== undefined && !['FUNCTIONAL_TEST', 'MANUAL_TEST', 'UNIT_TEST', 'OTHER'].includes(options.analysisType)) throw new Error('Coverage analysis type is invalid.');
    for (const value of [options.testConfig, options.toolName]) {
      if (value !== undefined && (typeof value !== 'string' || value.length > 4096)) throw new Error('Coverage publication metadata exceeds the supported limit.');
    }
    this.publicationState = 'publishing';
    this.#logger.info('Publishing coverage and test results to DTP...');
    try {
      const path = `/coverage/${encodeURIComponent(this.sessionId)}`;
      await this.request(path, 'POST', {
        sessionTag: this.#settings.sessionTag,
        analysisType: options.analysisType ?? 'FUNCTIONAL_TEST',
      }, {
        userId: this.#settings.userId,
        testConfig: options.testConfig,
        toolName: options.toolName ?? 'Playwright TypeScript',
        async: 'true',
      });
      const deadline = performance.now() + this.#settings.publishTimeoutMs;
      while (performance.now() < deadline) {
        const result = await this.request(path, 'GET', undefined, { userId: this.#settings.userId },
          Math.min(this.#settings.requestTimeoutMs, deadline - performance.now()));
        if (result.status === 'PUBLISHED') {
          this.publicationState = 'published';
          this.#logger.info('Successfully published coverage and results to DTP.');
          return;
        }
        if (result.status === 'ERROR') throw new Error('CTP reported a coverage publication error; inspect the CTP session.');
        if (!['IN_PROGRESS', 'NOT_PUBLISHED', 'PUBLISHING'].includes(String(result.status))) {
          throw new Error('CTP returned an unknown coverage publication status.');
        }
        this.#logger.debug('Coverage publication in progress', { status: String(result.status) });
        const remaining = deadline - performance.now();
        if (remaining > 0) await delay(Math.min(this.#settings.pollIntervalMs, remaining));
      }
      this.#logger.warn('CTP coverage publication timed out; publication state is unconfirmed.');
      throw new Error('CTP coverage publication timed out; publication state is unconfirmed.');
    } catch (error) {
      this.publicationState = 'unknown';
      this.#logger.error('Failed to publish coverage and results to DTP.');
      throw error;
    }
  }
}

/** @deprecated Use CoverageApiClient, matching the Java public API name. */
export { CoverageApiClient as CoverageClient };