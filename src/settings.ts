import { closeSync, openSync, readSync } from 'node:fs';
import properties from 'properties';

/**
 * Resolved coverage-integration.properties settings.
 *
 * Corresponds to the Java CoverageIntegrationSettings class. Property files use
 * the upstream Java keys; additional runtime controls use environment variables.
 * TypeScript exposes a configuration object rather than JVM property getters.
 */
export interface CoverageIntegrationSettings {
  /** CTP application base URL, for example https://ctp.example.test/em/. */
  ctpUrl: string;
  /** CTP environment containing the application's coverage agents. */
  environmentId: number;
  /** Coverage operator ID; required for multi-user agents. */
  userId?: string;
  /** Session tag attached to published results. */
  sessionTag?: string;
  /** Whether results should be published to DTP; defaults to true, matching Java. */
  publishEnabled?: boolean;
  /** Basic-auth username; not used when a bearer token is configured. */
  username?: string;
  /** Basic-auth password; do not log or serialize resolved settings. */
  password?: string;
  /** Bearer token taking precedence over Basic authentication. */
  token?: string;
  /** Explicit development-only opt-in to sending credentials over plain HTTP. */
  allowInsecureHttp?: boolean;
  /** Development-only opt-in to skipping certificate verification for the CTP HTTPS origin. */
  ignoreHttpsErrors?: boolean;
  /** Enables independent per-test parallel correlation identifiers. */
  parallel: boolean;
  /** Maximum duration of each CTP request in milliseconds. */
  requestTimeoutMs: number;
  /** Maximum duration of publication polling in milliseconds. */
  publishTimeoutMs: number;
  /** Delay between publication status polls in milliseconds. */
  pollIntervalMs: number;
}

/** @deprecated Use CoverageIntegrationSettings, matching the Java settings name. */
export type CoverageSettings = CoverageIntegrationSettings;

const prefix = 'parasoft.coverage.integration.';
const maxPropertiesBytes = 65_536;
const javaPropertyNames = new Set([
  'ctp.url',
  'ctp.envId',
  'ctp.auth.username',
  'ctp.auth.password',
  'ctp.auth.token',
  'ctp.userId',
  'dtp.sessionTag',
  'dtp.publish',
  'parallel.test.enabled',
].map(name => prefix + name));

/** Validates and snapshots settings for both file and direct-client callers. */
export function validateSettings(settings: CoverageIntegrationSettings): CoverageIntegrationSettings {
  let url: URL;
  try {
    url = new URL(settings.ctpUrl);
  } catch {
    throw new Error('CTP URL must be a complete HTTP or HTTPS base URL.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('CTP URL must not contain credentials, a query, or a fragment.');
  }
  if (/\/welcome\/?$/.test(url.pathname)) throw new Error('Use the CTP application base URL, not its welcome page.');
  if (!Number.isSafeInteger(settings.environmentId) || settings.environmentId <= 0) {
    throw new Error('CTP environment ID must be a positive safe integer.');
  }
  if (typeof settings.parallel !== 'boolean' || (settings.allowInsecureHttp !== undefined && typeof settings.allowInsecureHttp !== 'boolean')) {
    throw new Error('CTP parallel and insecure HTTP settings must be boolean values.');
  }
  if (settings.publishEnabled !== undefined && typeof settings.publishEnabled !== 'boolean') {
    throw new Error('CTP publication setting must be a boolean value.');
  }
  if (settings.ignoreHttpsErrors !== undefined && typeof settings.ignoreHttpsErrors !== 'boolean') {
    throw new Error('CTP ignoreHttpsErrors setting must be a boolean value.');
  }
  for (const name of ['requestTimeoutMs', 'publishTimeoutMs', 'pollIntervalMs'] as const) {
    if (!Number.isSafeInteger(settings[name]) || settings[name] <= 0 || settings[name] > 2_147_483_647) {
      throw new Error('CTP timeouts must be positive integers within the supported timer range.');
    }
  }
  for (const name of ['username', 'password', 'token', 'userId', 'sessionTag'] as const) {
    const value = settings[name];
    if (value !== undefined && (typeof value !== 'string' || value.length > 8192)) {
      throw new Error('CTP string settings must be strings no longer than 8192 characters.');
    }
  }
  if (settings.username && /[:\r\n]/.test(settings.username)) throw new Error('CTP Basic authentication username is invalid.');
  if (settings.token && /[\x00-\x20\x7f]/.test(settings.token)) throw new Error('CTP bearer token contains invalid characters.');
  if (settings.userId && !/^[A-Za-z0-9._~-]{1,256}$/.test(settings.userId)) throw new Error('CTP user ID is not a valid coverage operator token.');
  if (settings.parallel && !settings.userId) throw new Error('Parallel coverage requires a CTP user ID.');
  if (url.protocol === 'http:' && (settings.username || settings.password || settings.token) && settings.allowInsecureHttp !== true) {
    throw new Error('CTP authentication requires HTTPS; allowInsecureHttp is an explicit development-only exception.');
  }
  const result = { ...settings, ctpUrl: url.toString(), publishEnabled: settings.publishEnabled ?? true, ignoreHttpsErrors: settings.ignoreHttpsErrors ?? false };
  for (const name of ['username', 'password', 'token'] as const) {
    Object.defineProperty(result, name, { value: settings[name], enumerable: false });
  }
  return Object.freeze(result);
}

/**
 * Parses Java-style properties and resolves ${env_var:NAME} references.
 *
 * @param text - UTF-8 properties content using the Java integration's keys.
 * @param environment - Environment used for variable substitution and TypeScript runtime controls.
 * @returns Validated settings suitable for CoverageApiClient.
 * @throws If required settings or environment references are missing or invalid.
 */
export function parseSettings(
  text: string,
  environment: NodeJS.ProcessEnv = process.env,
): CoverageIntegrationSettings {
  if (Buffer.byteLength(text, 'utf8') > maxPropertiesBytes) throw new Error('Coverage properties exceed the 64 KiB limit.');
  let parsed: Record<string, unknown>;
  try {
    parsed = properties.parse(text, { sections: false, namespaces: false, variables: false }) as Record<string, unknown>;
  } catch {
    throw new Error('Coverage properties contain invalid syntax.');
  }
  for (const name of Object.keys(parsed)) {
    if (name.startsWith(prefix) && !javaPropertyNames.has(name)) {
      throw new Error('Unsupported coverage integration property. Use the Java property names; configure TypeScript-specific runtime options through PARASOFT_COVERAGE_* environment variables.');
    }
  }
  const runtimeValue = (name: string): string | undefined => {
    const raw = Object.hasOwn(environment, name) ? environment[name] : undefined;
    if (raw !== undefined && typeof raw !== 'string') throw new Error(`Environment variable ${name} must be a string.`);
    return raw;
  };
  const runtimePositive = (name: string, fallback: number): number => {
    const raw = runtimeValue(name);
    if (raw === undefined) return fallback;
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) <= 0) {
      throw new Error(`Environment variable ${name} must be a positive safe integer.`);
    }
    return Number(raw);
  };
  const value = (name: string): string | undefined => {
    const raw = Object.hasOwn(parsed, prefix + name) ? parsed[prefix + name] : undefined;
    if (raw === undefined) return undefined;
    return String(raw).replace(/\$\{env_var:([^}]+)\}/g, (_match, key: string) => {
      if (!Object.hasOwn(environment, key) || typeof environment[key] !== 'string') {
        throw new Error(`Missing environment variable referenced by property ${prefix + name}.`);
      }
      return environment[key]!;
    });
  };
  const required = (name: string): string => {
    const resolved = value(name);
    if (!resolved?.trim()) throw new Error(`Missing required property ${prefix + name}.`);
    return resolved;
  };
  const positive = (name: string, fallback?: number): number => {
    const raw = value(name);
    if (raw === undefined && fallback !== undefined) return fallback;
    if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) <= 0) {
      throw new Error(`Property ${prefix + name} must be a positive safe integer.`);
    }
    return Number(raw);
  };
  let ctpUrl: URL;
  try {
    ctpUrl = new URL(required('ctp.url'));
  } catch {
    throw new Error(`Property ${prefix}ctp.url must be a complete HTTP or HTTPS base URL.`);
  }
  if (!['http:', 'https:'].includes(ctpUrl.protocol) || ctpUrl.username || ctpUrl.password || ctpUrl.search || ctpUrl.hash) {
    throw new Error(`Property ${prefix}ctp.url must be an HTTP or HTTPS base URL without credentials, query, or fragment.`);
  }
  if (/\/welcome\/?$/.test(ctpUrl.pathname)) {
    throw new Error('Use the CTP application base URL ending in /em/, not its /welcome page.');
  }
  const parallel = value('parallel.test.enabled') ?? 'false';
  if (parallel !== 'true' && parallel !== 'false') {
    throw new Error(`Property ${prefix}parallel.test.enabled must be true or false.`);
  }
  const userId = value('ctp.userId');
  if (userId && /[\s,;=\r\n]/.test(userId)) {
    throw new Error(`Property ${prefix}ctp.userId must be a valid baggage token value.`);
  }
  if (parallel === 'true' && !userId) {
    throw new Error(`Parallel coverage requires property ${prefix}ctp.userId.`);
  }
  const allowInsecureHttp = runtimeValue('PARASOFT_COVERAGE_ALLOW_INSECURE_HTTP') ?? 'false';
  if (allowInsecureHttp !== 'true' && allowInsecureHttp !== 'false') {
    throw new Error('Environment variable PARASOFT_COVERAGE_ALLOW_INSECURE_HTTP must be true or false.');
  }
  const ignoreHttpsErrors = runtimeValue('PARASOFT_COVERAGE_IGNORE_HTTPS_ERRORS') ?? 'false';
  if (ignoreHttpsErrors !== 'true' && ignoreHttpsErrors !== 'false') {
    throw new Error('Environment variable PARASOFT_COVERAGE_IGNORE_HTTPS_ERRORS must be true or false.');
  }
  const publish = value('dtp.publish') ?? 'true';
  if (publish !== 'true' && publish !== 'false') {
    throw new Error(`Property ${prefix}dtp.publish must be true or false.`);
  }
  return validateSettings({
    ctpUrl: ctpUrl.toString(),
    environmentId: positive('ctp.envId'),
    userId,
    sessionTag: value('dtp.sessionTag'),
    publishEnabled: publish === 'true',
    username: value('ctp.auth.username'),
    password: value('ctp.auth.password'),
    token: value('ctp.auth.token'),
    allowInsecureHttp: allowInsecureHttp === 'true',
    ignoreHttpsErrors: ignoreHttpsErrors === 'true',
    parallel: parallel === 'true',
    requestTimeoutMs: runtimePositive('PARASOFT_COVERAGE_HTTP_TIMEOUT_MS', 30_000),
    publishTimeoutMs: runtimePositive('PARASOFT_COVERAGE_PUBLISH_TIMEOUT_MS', 600_000),
    pollIntervalMs: runtimePositive('PARASOFT_COVERAGE_PUBLISH_POLL_INTERVAL_MS', 2_000),
  });
}

/**
 * Loads the configuration file used by the coverage integration.
 *
 * @param path - Properties file path; defaults to the working directory.
 * @returns Parsed settings with environment references resolved.
 * @throws If the file cannot be read or settings validation fails.
 */
export function loadSettings(path = 'coverage-integration.properties'): CoverageIntegrationSettings {
  const descriptor = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(maxPropertiesBytes + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = readSync(descriptor, buffer, size, buffer.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > maxPropertiesBytes) throw new Error('Coverage properties exceed the 64 KiB limit.');
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size));
    } catch {
      throw new Error('Coverage properties must contain valid UTF-8.');
    }
    return parseSettings(text);
  } finally {
    closeSync(descriptor);
  }
}