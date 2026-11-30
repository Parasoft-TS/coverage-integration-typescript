import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { Server as HttpsServer } from 'node:https';
import type { RequestListener } from 'node:http';
import selfsigned from 'selfsigned';
import { mkdtemp, writeFile, rm, readFile, mkdir, copyFile, stat, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { CoverageApiClient, CoverageClient, loadSettings, parseSettings } from '../dist/index.js';
import type { CoverageLogLevel, CoverageLogSink } from '../dist/index.js';
import { isCoverageTarget, mergeBaggage } from '../dist/playwright.js';
import globalSetup from '../dist/global-setup.js';
import { createCoverageLogger } from '../dist/logging.js';
import type { FullConfig } from '@playwright/test';

const prefix = 'parasoft.coverage.integration.';
const settingsText = `${prefix}ctp.url=http://127.0.0.1:8080/em/\n${prefix}ctp.envId=1\n`;

test('logging: levels filter output and invalid levels fail before use', () => {
  for (const [level, expected] of [
    ['debug', ['debug', 'info', 'warn', 'error']],
    ['info', ['info', 'warn', 'error']],
    ['warn', ['warn', 'error']],
    ['error', ['error']],
    ['off', []],
  ] as const) {
    const entries: string[] = [];
    const logger = createCoverageLogger({ level, sink: entryLevel => { entries.push(entryLevel); } });
    logger.debug('Debug');
    logger.info('Info');
    logger.warn('Warning');
    logger.error('Error');
    assert.deepEqual(entries, expected);
  }
  assert.throws(() => createCoverageLogger({ level: 'invalid' as 'info' }), /LOG_LEVEL must be/);
});

test('logging: fields are redacted, bounded and protected against console injection', async () => {
  const entries: string[] = [];
  const logger = createCoverageLogger({ level: 'debug', secrets: ['fixture-secret'], sink: (_level, message) => { entries.push(message); } });
  logger.debug('Test event', { test: 'fixture-secret\n\u001b[31m\u2028forged', testCase: 'long'.repeat(1000) });
  assert.ok(!entries[0].includes('fixture-secret'));
  assert.ok(entries[0].includes('[REDACTED]'));
  assert.ok(!/[\n\r\u001b\u2028]/.test(entries[0]));
  assert.ok(entries[0].length < 800);
  const broken = createCoverageLogger({ level: 'debug', sink: () => { throw new Error('Sink failure'); } });
  assert.doesNotThrow(() => broken.info('Still safe'));
  const rejected = createCoverageLogger({ level: 'debug', sink: async () => { throw new Error('Async sink failure'); } });
  rejected.info('Still safe asynchronously');
  await new Promise(resolve => setImmediate(resolve));
});

test('logging: environment selects console verbosity and explicit options take precedence', context => {
  const previous = process.env.PARASOFT_COVERAGE_LOG_LEVEL;
  const entries: string[] = [];
  context.mock.method(console, 'debug', (message: string) => { entries.push(message); });
  context.mock.method(console, 'info', (message: string) => { entries.push(message); });
  try {
    delete process.env.PARASOFT_COVERAGE_LOG_LEVEL;
    const normal = createCoverageLogger();
    normal.debug('Hidden');
    normal.info('Visible');
    assert.equal(entries.length, 1);
    process.env.PARASOFT_COVERAGE_LOG_LEVEL = 'debug';
    createCoverageLogger().debug('Debug enabled');
    assert.equal(entries.length, 2);
    process.env.PARASOFT_COVERAGE_LOG_LEVEL = 'invalid';
    assert.throws(() => createCoverageLogger(), /LOG_LEVEL must be/);
    assert.doesNotThrow(() => createCoverageLogger({ level: 'off' }));
  } finally {
    if (previous === undefined) delete process.env.PARASOFT_COVERAGE_LOG_LEVEL;
    else process.env.PARASOFT_COVERAGE_LOG_LEVEL = previous;
  }
});

test('Java-style properties resolve environment references without exposing credentials', () => {
  const settings = parseSettings(settingsText + `${prefix}ctp.auth.password=\${env_var:CTP_PASSWORD}\n`, { CTP_PASSWORD: 'fixture-secret', PARASOFT_COVERAGE_ALLOW_INSECURE_HTTP: 'true' });
  assert.equal(settings.password, 'fixture-secret');
  assert.equal(settings.environmentId, 1);
  assert.equal(settings.parallel, false);
  assert.throws(() => parseSettings(settingsText + `${prefix}ctp.auth.password=\${env_var:MISSING}\n`, {}), /Missing environment variable/);
});

test('configuration rejects invalid environment IDs and the UI welcome URL', () => {
  assert.throws(() => parseSettings(settingsText.replace('envId=1', 'envId=bad')), /positive safe integer/);
  assert.throws(() => parseSettings(settingsText.replace('/em/', '/em/welcome')), /not its \/welcome page/);
  assert.throws(() => parseSettings(settingsText + `${prefix}parallel.test.enabled=true\n`), /requires property/);
});

function mockClient(responses: Array<object | number>, extra = '', runtimeOptions: NodeJS.ProcessEnv = {}, loggingOptions: {
  logLevel?: CoverageLogLevel;
  logSink?: CoverageLogSink;
} = {}) {
  const calls: Array<{ url: URL; options: RequestInit; body: Record<string, unknown> }> = [];
  const settings = parseSettings(settingsText + extra, { PARASOFT_COVERAGE_ALLOW_INSECURE_HTTP: 'true', ...runtimeOptions });
  const client = new CoverageApiClient(settings, {
    ...loggingOptions,
    fetch: (async (input: string | URL | Request, options: RequestInit = {}) => {
      calls.push({ url: new URL(String(input)), options, body: JSON.parse(String(options.body ?? '{}')) });
      const next = responses.shift();
      assert.notEqual(next, undefined, 'Unexpected CTP request');
      if (next && typeof next === 'object' && 'baggage' in next && (next.baggage === '$parallel' || next.baggage === '$parallel-conflict')) {
        const operator = `test-operator-id=operator+${calls.at(-1)!.body.parallelId}`;
        return Response.json({ baggage: next.baggage === '$parallel-conflict' ? `${operator}, test-operator-id=other` : operator });
      }
      return typeof next === 'number' ? new Response(null, { status: next }) : Response.json(next);
    }) as typeof fetch,
  });
  return { client, calls };
}

test('logging: lifecycle and publication follow Java event levels without leaking secrets', async () => {
  const entries: Array<{ level: string; message: string }> = [];
  const extra = `${prefix}ctp.auth.username=fixture-login\n${prefix}ctp.auth.password=fixture-password\n`;
  const { client } = mockClient([
    { session: 'fixture-password' }, {}, {}, {}, {},
    { status: 'PUBLISHING', message: 'SERVER_SECRET' },
    { status: 'PUBLISHING', message: 'SERVER_SECRET' }, { status: 'PUBLISHED', message: 'SERVER_SECRET' },
  ], extra, { PARASOFT_COVERAGE_PUBLISH_POLL_INTERVAL_MS: '1' }, {
    logLevel: 'debug', logSink: (level, message) => { entries.push({ level, message }); },
  });
  await client.startSession();
  const context = await client.startTest('fixture-password', 'fixture-login');
  await client.stopTest(context, 'PASS', 'DO_NOT_LOG_TEST_MESSAGE');
  await client.stopSession();
  await client.publishResults({ testConfig: 'PRIVATE_QUERY' });
  const output = entries.map(entry => entry.message).join('\n');
  for (const secret of ['fixture-login', 'fixture-password', 'SERVER_SECRET', 'DO_NOT_LOG_TEST_MESSAGE', 'PRIVATE_QUERY', Buffer.from('fixture-login:fixture-password').toString('base64')]) {
    assert.ok(!output.includes(secret), `Logging exposed ${secret}`);
  }
  const count = (level: string, text: string) => entries.filter(entry => entry.level === level && entry.message.includes(text)).length;
  assert.equal(count('info', 'Starting Parasoft coverage session'), 1);
  assert.equal(count('info', 'Stopping Parasoft coverage session'), 1);
  assert.equal(count('info', 'Publishing coverage and test results to DTP...'), 1);
  assert.equal(count('info', 'Successfully published coverage and results to DTP.'), 1);
  assert.equal(count('debug', 'Coverage publication in progress'), 2);
  assert.equal(count('debug', 'Started Parasoft coverage test'), 1);
  assert.equal(count('debug', 'Stopped Parasoft coverage test'), 1);
  assert.ok(output.includes('authentication="basic"'));
  assert.ok(output.includes('status=200'));
});

test('logging: disabled publication and errors are reported once without changing failures', async () => {
  const entries: string[] = [];
  const logging = { logLevel: 'info' as const, logSink: (_level: string, message: string) => { entries.push(message); } };
  const disabled = mockClient([], `${prefix}dtp.publish=false\n`, {}, logging);
  await disabled.client.publishResults();
  assert.equal(disabled.calls.length, 0);
  assert.equal(entries.filter(entry => entry.includes('disabled; skipping publication')).length, 1);
  for (const failure of [500, { status: 'ERROR', message: 'PRIVATE_SERVER_MESSAGE' }, { status: 'UNKNOWN' }]) {
    entries.length = 0;
    const responses = typeof failure === 'number'
      ? [{ session: 'session' }, {}, failure]
      : [{ session: 'session' }, {}, {}, failure];
    const { client } = mockClient(responses, '', {}, logging);
    await client.startSession();
    await client.stopSession();
    await assert.rejects(client.publishResults());
    assert.equal(entries.filter(entry => entry.includes('Failed to publish coverage and results to DTP.')).length, 1);
    assert.ok(!entries.join('\n').includes('PRIVATE_SERVER_MESSAGE'));
  }
});

test('logging: timeout and blocked publication remain failures and never report success', async () => {
  const entries: string[] = [];
  const logging = { logLevel: 'debug' as const, logSink: (_level: string, message: string) => { entries.push(message); } };
  const timeout = mockClient([
    { session: 'session' }, {}, {}, ...Array.from({ length: 20 }, () => ({ status: 'PUBLISHING' })),
  ], '', { PARASOFT_COVERAGE_PUBLISH_TIMEOUT_MS: '20', PARASOFT_COVERAGE_PUBLISH_POLL_INTERVAL_MS: '100' }, logging);
  await timeout.client.startSession();
  await timeout.client.stopSession();
  await assert.rejects(timeout.client.publishResults(), /publication timed out/);
  assert.equal(entries.filter(entry => entry.includes('WARN CTP coverage publication timed out')).length, 1);
  assert.equal(entries.filter(entry => entry.includes('ERROR Failed to publish')).length, 1);
  const blocked = mockClient([{ session: 'session' }, {}, 503, {}], '', {}, logging);
  await blocked.client.startSession();
  const context = await blocked.client.startTest('suite', 'case');
  await assert.rejects(blocked.client.stopTest(context, 'PASS'), /HTTP 503/);
  await blocked.client.stopSession();
  await assert.rejects(blocked.client.publishResults(), /unconfirmed/);
  assert.equal(blocked.calls.length, 4);
  assert.ok(entries.some(entry => entry.includes('Automatic publication blocked')));
  assert.ok(!entries.some(entry => entry.includes('Successfully published')));
});

test('logging: sink failures cannot interrupt lifecycle cleanup or publication', async () => {
  const { client, calls } = mockClient([
    { session: 'session' }, {}, {}, {}, {}, { status: 'PUBLISHED' },
  ], '', {}, { logLevel: 'debug', logSink: () => { throw new Error('Private sink failure'); } });
  await client.startSession();
  const context = await client.startTest('suite', 'case');
  await client.stopTest(context, 'PASS');
  await client.stopSession();
  await client.publishResults();
  assert.equal(calls.length, 6);
});

test('CTP v3 lifecycle, correlation, and publication match the Java wire contract', async () => {
  const { client, calls } = mockClient([
    { session: 'session / one' }, { baggage: '$parallel' }, {}, {}, {},
    { status: 'PUBLISHING' }, { status: 'PUBLISHED' },
  ], `${prefix}parallel.test.enabled=true\n${prefix}ctp.userId=operator\n${prefix}dtp.sessionTag=example\n`, { PARASOFT_COVERAGE_PUBLISH_POLL_INTERVAL_MS: '1' });
  assert.equal(await client.startSession(), 'session / one');
  const context = await client.startTest('suite', 'case');
  assert.equal(context.baggage, `test-operator-id=operator+${context.parallelId}`);
  assert.match(context.parallelId!, /^[0-9a-f-]{36}$/);
  await client.stopTest(context, 'PASS');
  await client.stopSession();
  await client.publishResults({ testConfig: 'config name' });
  assert.equal(calls.length, 7);
  assert.equal(calls[0].url.pathname, '/em/api/v3/environments/1/agents/session/start');
  assert.deepEqual(calls[0].body, { userId: 'operator' });
  assert.deepEqual(calls[1].body, { userId: 'operator', parallelId: context.parallelId, test: 'suite', testCase: 'case' });
  assert.equal(calls[2].body.parallelId, context.parallelId);
  assert.equal(calls[2].body.result, 'PASS');
  assert.equal(calls[4].url.pathname, '/em/api/v3/environments/1/coverage/session%20%2F%20one');
  assert.equal(calls[4].url.searchParams.get('testConfig'), 'config name');
  assert.equal(calls[4].url.searchParams.get('async'), 'true');
  assert.deepEqual(calls[4].body, { sessionTag: 'example', analysisType: 'FUNCTIONAL_TEST' });
  assert.equal(calls[5].options.method, 'GET');
});

test('conformance: Java lifecycle payloads and ordering hold for each mode and result', async () => {
  for (const mode of ['single-user', 'multi-user', 'parallel'] as const) {
    for (const result of ['PASS', 'FAIL', 'INCOMPLETE'] as const) {
      const user = mode === 'single-user' ? {} : { userId: 'operator' };
      const extra = `${prefix}dtp.sessionTag=contract\n`
        + (mode === 'single-user' ? '' : `${prefix}ctp.userId=operator\n`)
        + (mode === 'parallel' ? `${prefix}parallel.test.enabled=true\n` : '');
      const { client, calls } = mockClient([
        { session: 'contract-session' }, mode === 'parallel' ? { baggage: '$parallel' } : {},
        {}, {}, {}, { status: 'PUBLISHED' },
      ], extra);
      await client.startSession();
      const context = await client.startTest('ContractSuite', 'testCase');
      const parallel = context.parallelId ? { parallelId: context.parallelId } : {};
      const message = result === 'FAIL' ? 'Synthetic test failure' : undefined;
      await client.stopTest(context, result, message);
      await client.stopSession();
      await client.publishResults();
      assert.deepEqual(calls.map(call => [call.options.method, call.url.pathname]), [
        ['POST', '/em/api/v3/environments/1/agents/session/start'],
        ['POST', '/em/api/v3/environments/1/agents/test/start'],
        ['POST', '/em/api/v3/environments/1/agents/test/stop'],
        ['POST', '/em/api/v3/environments/1/agents/session/stop'],
        ['POST', '/em/api/v3/environments/1/coverage/contract-session'],
        ['GET', '/em/api/v3/environments/1/coverage/contract-session'],
      ]);
      assert.deepEqual(calls[0].body, user);
      assert.deepEqual(calls[1].body, { ...user, ...parallel, test: 'ContractSuite', testCase: 'testCase' });
      assert.deepEqual(calls[2].body, {
        ...user, ...parallel, test: 'ContractSuite', testCase: 'testCase', result,
        ...(message ? { message } : {}),
      });
      assert.deepEqual(calls[3].body, user);
      assert.deepEqual(calls[4].body, { sessionTag: 'contract', analysisType: 'FUNCTIONAL_TEST' });
      assert.equal(calls[4].url.searchParams.get('async'), 'true');
      assert.equal(calls[4].url.searchParams.get('userId'), mode === 'single-user' ? null : 'operator');
      assert.equal(calls[5].url.searchParams.get('userId'), mode === 'single-user' ? null : 'operator');
      assert.equal(context.baggage, mode === 'single-user' ? undefined
        : `test-operator-id=operator${context.parallelId ? '+' + context.parallelId : ''}`);
    }
  }
});

test('conformance: Java publication analysis types and optional metadata are preserved', async () => {
  for (const analysisType of ['FUNCTIONAL_TEST', 'MANUAL_TEST', 'UNIT_TEST', 'OTHER'] as const) {
    const { client, calls } = mockClient([
      { session: 'analysis-session' }, {}, {}, { status: 'PUBLISHED' },
    ], `${prefix}ctp.userId=operator\n${prefix}dtp.sessionTag=contract-tag\n`);
    await client.startSession();
    await client.stopSession();
    await client.publishResults({ analysisType, testConfig: 'custom configuration', toolName: 'custom tool' });
    assert.deepEqual(calls[2].body, { sessionTag: 'contract-tag', analysisType });
    assert.equal(calls[2].url.searchParams.get('testConfig'), 'custom configuration');
    assert.equal(calls[2].url.searchParams.get('toolName'), 'custom tool');
    assert.equal(calls[2].url.searchParams.get('userId'), 'operator');
    assert.equal(calls[3].url.searchParams.get('userId'), 'operator');
  }
});

test('conformance: API URL normalization and Basic authentication match Java defaults', async () => {
  for (const baseURL of ['http://127.0.0.1:8080/em', 'http://127.0.0.1:8080/em/', 'http://127.0.0.1:8080/em/api', 'http://127.0.0.1:8080/em/api///']) {
    for (const [username, password, expectedCredentials] of [
      ['fixture-user', 'fixture-password', 'fixture-user:fixture-password'],
      ['Andr\u00e9', 'p\u00e4ss', 'Andr\u00e9:p\u00e4ss'],
      ['fixture-user', 'secret\u{1f600}', 'fixture-user:secret?'],
    ]) {
      const settings = parseSettings(settingsText.replace('http://127.0.0.1:8080/em/', baseURL)
        + `${prefix}ctp.auth.username=${username}\n${prefix}ctp.auth.password=${password}\n`,
      { PARASOFT_COVERAGE_ALLOW_INSECURE_HTTP: 'true' });
      let requests = 0;
      let sentURL = '';
      let sentAuthorization = '';
      const client = new CoverageApiClient(settings, {
        fetch: (async (input, options) => {
          requests += 1;
          sentURL = String(input);
          sentAuthorization = (options!.headers as Record<string, string>).Authorization;
          return Response.json({ session: 'basic-session' });
        }) as typeof fetch,
      });
      assert.equal(await client.startSession(), 'basic-session');
      assert.equal(requests, 1);
      assert.equal(new URL(sentURL).pathname, '/em/api/v3/environments/1/agents/session/start');
      assert.equal(sentAuthorization, `Basic ${Buffer.from(expectedCredentials, 'latin1').toString('base64')}`);
    }
  }
});

test('bearer authentication takes precedence and requests refuse redirects', async () => {
  const { client, calls } = mockClient([{ session: 'one' }], `${prefix}ctp.auth.token=fixture-token\n${prefix}ctp.auth.username=user\n${prefix}ctp.auth.password=secret\n`);
  await client.startSession();
  assert.equal((calls[0].options.headers as Record<string, string>).Authorization, 'Bearer fixture-token');
  assert.equal(calls[0].options.redirect, 'error');
});

test('serial multi-user mode falls back to the Java userId baggage format', async () => {
  const { client } = mockClient([{ session: 'one' }, {}], `${prefix}ctp.userId=operator\n`);
  await client.startSession();
  assert.equal((await client.startTest('suite', 'case')).baggage, 'test-operator-id=operator');
});

test('missing parallel baggage stops the affected test as incomplete and fails closed', async () => {
  const { client, calls } = mockClient([{ session: 'one' }, {}, {}], `${prefix}parallel.test.enabled=true\n${prefix}ctp.userId=operator\n`);
  await client.startSession();
  await assert.rejects(client.startTest('suite', 'case'), /did not return Baggage/);
  assert.equal(calls[2].body.result, 'INCOMPLETE');
});

test('HTTP failure and missing session IDs are errors, not successful coverage', async () => {
  await assert.rejects(mockClient([401]).client.startSession(), /HTTP 401/);
  await assert.rejects(mockClient([{}]).client.startSession(), /session ID/);
});

test('publication errors and deadline expiry fail without repeating the upload', async () => {
  const { client, calls } = mockClient([{ session: 'one' }, {}, {}, { status: 'ERROR', message: 'fixture-secret' }]);
  await client.startSession();
  await client.stopSession();
  await assert.rejects(client.publishResults(), error => error instanceof Error && /publication error/.test(error.message) && !error.message.includes('fixture-secret'));
  assert.equal(calls.filter(call => call.options.method === 'POST' && call.url.pathname.includes('/coverage/')).length, 1);
  const timeout = mockClient([{ session: 'two' }, {}, {}, ...Array.from({ length: 20 }, () => ({ status: 'PUBLISHING' }))], '', { PARASOFT_COVERAGE_PUBLISH_TIMEOUT_MS: '20', PARASOFT_COVERAGE_PUBLISH_POLL_INTERVAL_MS: '100' });
  await timeout.client.startSession();
  await timeout.client.stopSession();
  await assert.rejects(timeout.client.publishResults(), /coverage publication timed out/);
});

test('baggage merge preserves unrelated tracing and replaces stale coverage identity', () => {
  assert.equal(mergeBaggage('trace=value, test-operator-id=old', 'test-operator-id=new'), 'trace=value, test-operator-id=new');
});

test('security: page-supplied operator aliases cannot compete with the CTP identity', () => {
  assert.equal(
    mergeBaggage('trace=value, Test-Operator-Id=spoofed, test-operator-id=stale', 'test-operator-id=current'),
    'trace=value, test-operator-id=current',
  );
});

test('correlation scope matches only the application origin and context path', () => {
  const base = 'https://app.example.test/parabank/index.htm';
  assert.equal(isCoverageTarget('https://app.example.test/parabank/overview.htm', base), true);
  assert.equal(isCoverageTarget('https://other.example.test/parabank/overview.htm', base), false);
  assert.equal(isCoverageTarget('https://app.example.test/em/api/', base), false);
  assert.equal(isCoverageTarget('https://app.example.test/parabank-other/index.htm', base), false);
  assert.equal(isCoverageTarget('https://app.example.test/em/api/', 'https://app.example.test/parabank'), false);
  assert.equal(isCoverageTarget('https://app.example.test/parabank/overview.htm', 'https://app.example.test/parabank'), true);
});

test('security: encoded request paths cannot escape application baggage scope', () => {
  const base = 'https://app.example.test/app/index.htm';
  for (const path of [
    '/app/%2e%2e%2fem/',
    '/app/%252e%252e%252fem/',
    '/app/%2e%2e%5cem/',
    '/app/%00name',
    '/app/%E0%A4%A',
    '/other/%252e%252e%252fapp/private',
  ]) {
    assert.equal(isCoverageTarget(new URL(path, base).toString(), base), false, path);
  }
  assert.equal(isCoverageTarget('https://app.example.test/app/report%20name', base), true);
  assert.equal(isCoverageTarget('https://app.example.test/app/version%2Ejson', base), true);
  assert.equal(isCoverageTarget('https://app.example.test.evil/app/index.htm', base), false);
  assert.equal(isCoverageTarget('https://app.example.test@evil.test/app/index.htm', base), false);
});

test('parallel coverage rejects baggage belonging to another test', async () => {
  const { client, calls } = mockClient([{ session: 'one' }, { baggage: 'test-operator-id=operator+other' }, {}], `${prefix}parallel.test.enabled=true\n${prefix}ctp.userId=operator\n`);
  await client.startSession();
  await assert.rejects(client.startTest('suite', 'case'), /does not identify/);
  assert.equal(calls[2].body.result, 'INCOMPLETE');
});

test('Java-aligned factory and the original client alias remain compatible', async () => {
  assert.equal(CoverageClient, CoverageApiClient);
  const directory = await mkdtemp(join(tmpdir(), 'coverage-settings-'));
  try {
    const path = join(directory, 'coverage-integration.properties');
    await writeFile(path, settingsText);
    const client = CoverageApiClient.createFromSettings(path);
    assert.ok(client instanceof CoverageApiClient);
    await assert.rejects(client.startTest('suite', 'case'), /active coverage session/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function listen(server: Server | HttpsServer): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server | HttpsServer): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

async function runNode(args: string[], cwd: string, environment: NodeJS.ProcessEnv = process.env) {
  return new Promise<{ code: number | null; text: string }>((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    const timer = setTimeout(() => child.kill(), 90_000);
    child.stdout.on('data', data => { text += String(data); });
    child.stderr.on('data', data => { text += String(data); });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => { clearTimeout(timer); resolve({ code, text }); });
  });
}

async function browserRun(parallel: boolean, intentionalFailure = false, publicationFailure = false, packagedConsumer = false, uncertainStop = false, disablePublishing = false, correlationFailure = false) {
  const directory = await mkdtemp(join(tmpdir(), 'coverage-typescript-'));
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const applicationBaggage: string[] = [];
  const scopeExitBaggage: string[] = [];
  const external = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ baggage: request.headers.baggage ?? null, authorization: request.headers.authorization ?? null }));
  });
  const externalURL = await listen(external);
  const server = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url?.startsWith('/em/api/')) {
      assert.equal(request.headers.authorization, `Basic ${Buffer.from('fixture-user:fixture-password').toString('base64')}`);
      let text = '';
      for await (const chunk of request) text += String(chunk);
      const body = JSON.parse(text || '{}') as Record<string, unknown>;
      const path = new URL(request.url, 'http://localhost').pathname;
      calls.push({ path, body });
      if (uncertainStop && path.endsWith('/test/stop')) {
        response.statusCode = 503;
        response.end('{}');
      }
      else if (path.endsWith('/session/start')) response.end(JSON.stringify({ session: 'fixture-session' }));
      else if (path.endsWith('/test/start')) response.end(JSON.stringify({ baggage: `test-operator-id=fixture-user${body.parallelId ? '+' + body.parallelId : ''}` }));
      else if (path.endsWith('/coverage/fixture-session') && request.method === 'GET') response.end(JSON.stringify({ status: publicationFailure ? 'ERROR' : 'PUBLISHED' }));
      else response.end('{}');
    } else if (request.url === '/app/login' && request.method === 'POST') {
      for await (const chunk of request) { void chunk; }
      response.writeHead(303, { Location: '/app/login-step', 'Set-Cookie': 'login=present; Path=/app/; HttpOnly' });
      response.end();
    } else if (request.url === '/app/login-step') {
      applicationBaggage.push(String(request.headers.baggage ?? ''));
      response.writeHead(307, { Location: '/app/after-login' });
      response.end();
    } else if (request.url === '/app/redirect') {
      response.writeHead(302, { Location: '/outside-redirect' });
      response.end();
    } else if (request.url === '/outside-redirect') {
      scopeExitBaggage.push(String(request.headers.baggage ?? ''));
      response.writeHead(307, { Location: externalURL });
      response.end();
    } else {
      applicationBaggage.push(String(request.headers.baggage ?? ''));
      response.setHeader('Set-Cookie', 'fixture=present; Path=/app/; HttpOnly');
      if (packagedConsumer) {
        response.setHeader('Content-Type', 'text/html');
        response.end('<!doctype html><title>ParaBank</title><main>Consumer fixture application</main>');
      } else {
        response.end(JSON.stringify({ baggage: request.headers.baggage ?? null, cookie: request.headers.cookie ?? null, authorization: request.headers.authorization ?? null }));
      }
    }
  });
  try {
    const serverURL = await listen(server);
    const settingsPath = join(directory, 'coverage-integration.properties');
    await writeFile(settingsPath, [
      `${prefix}ctp.url=${serverURL}/em/`, `${prefix}ctp.envId=1`,
      `${prefix}ctp.userId=fixture-user`, `${prefix}parallel.test.enabled=${parallel}`,
      `${prefix}dtp.publish=${!disablePublishing}`,
      `${prefix}ctp.auth.username=fixture-user`, `${prefix}ctp.auth.password=fixture-password`,
    ].join('\n'));
    const root = fileURLToPath(new URL('..', import.meta.url));
    let cwd = root;
    let cli = fileURLToPath(import.meta.resolve('@playwright/test/cli'));
    let config = 'tests/playwright.config.ts';
    if (packagedConsumer) {
      const npmCLI = process.env.npm_execpath;
      assert.ok(npmCLI, 'Run this check through npm test or npm run test:consumer.');
      const metadata = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      const externalPackage = process.env.COVERAGE_TEST_PACKAGE ?? process.env.COVERAGE_TEST_TARBALL;
      const folderPackage = externalPackage ? (await stat(externalPackage)).isDirectory() : false;
      if (!externalPackage) {
        const packed = await runNode([npmCLI, 'pack', '--ignore-scripts', '--pack-destination', directory], root);
        assert.equal(packed.code, 0, packed.text);
      }
      const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'));
      cwd = join(directory, 'consumer');
      await mkdir(join(cwd, 'tests'), { recursive: true });
      await writeFile(join(cwd, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
      const dependencies = ['@playwright/test', 'typescript', '@types/node'].map(name => `${name}@${lock.packages[`node_modules/${name}`].version}`);
      const installed = await runNode([
        npmCLI, 'install', ...(folderPackage ? ['--save-dev', '--install-links'] : ['--ignore-scripts']), '--no-audit', '--no-fund',
        externalPackage ?? join(directory, `${metadata.name}-${metadata.version}.tgz`), ...dependencies,
      ], cwd);
      assert.equal(installed.code, 0, installed.text);
      if (folderPackage) {
        assert.equal((await lstat(join(cwd, 'node_modules', metadata.name))).isSymbolicLink(), false);
        const cleanInstall = await runNode([npmCLI, 'ci', '--install-links', '--no-audit', '--no-fund'], cwd);
        assert.equal(cleanInstall.code, 0, cleanInstall.text);
        assert.equal((await lstat(join(cwd, 'node_modules', metadata.name))).isSymbolicLink(), false);
      }
      const audited = await runNode([npmCLI, 'audit', '--audit-level=low'], cwd);
      assert.equal(audited.code, 0, audited.text);
      for (const file of ['playwright.config.ts', 'tsconfig.json', 'tests/fixtures.ts', 'tests/parabank.spec.ts']) {
        await copyFile(join(root, 'examples', 'playwright', file), join(cwd, file));
      }
      if (process.env.FIXTURE_BROWSER_CHANNEL) {
        config = 'browser-channel.config.ts';
        await writeFile(join(cwd, config), [
          "import { defineConfig } from '@playwright/test';",
          "import configuration from './playwright.config.js';",
          'export default defineConfig(configuration, { use: { channel: process.env.FIXTURE_BROWSER_CHANNEL } });',
        ].join('\n'));
      }
      const compiled = await runNode([join(cwd, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json'], cwd);
      assert.equal(compiled.code, 0, compiled.text);
      cli = join(cwd, 'node_modules/@playwright/test/cli.js');
      if (!process.env.FIXTURE_BROWSER_CHANNEL) config = 'playwright.config.ts';
    }
    const output = await runNode([cli, 'test', '--config', config], cwd, {
      ...process.env,
      PARASOFT_COVERAGE_SETTINGS: settingsPath,
      PARASOFT_COVERAGE_ALLOW_INSECURE_HTTP: 'true',
      PARASOFT_COVERAGE_LOG_LEVEL: 'debug',
      BASE_URL: `${serverURL}/app/index.htm`,
      FIXTURE_BASE_URL: `${serverURL}/app/index.htm`,
      FIXTURE_OUTPUT_DIR: join(directory, 'artifacts'),
      FIXTURE_WORKERS: parallel ? '2' : '1',
      FIXTURE_FAIL: String(intentionalFailure),
      FIXTURE_CORRELATION_FAILURE: String(correlationFailure),
    });
    assert.equal(output.code, intentionalFailure || publicationFailure || uncertainStop || correlationFailure ? 1 : 0, output.text);
    const logLines = output.text.split(/\r?\n/).filter(line => line.includes('[parasoft.coverage.integration]'));
    assert.equal(logLines.filter(line => line.includes('INFO Starting Parasoft coverage session')).length, 1, output.text);
    assert.equal(logLines.filter(line => line.includes('DEBUG Started Parasoft coverage test')).length, packagedConsumer ? 1 : 2, output.text);
    assert.equal(logLines.filter(line => line.includes('DEBUG Stopped Parasoft coverage test')).length, uncertainStop ? 0 : packagedConsumer ? 1 : 2, output.text);
    assert.ok(!logLines.some(line => line.includes('fixture-password') || line.includes(Buffer.from('fixture-user:fixture-password').toString('base64'))), 'Credentials leaked in coverage logs');
    assert.equal(calls.filter(call => call.path.endsWith('/session/start')).length, 1, output.text);
    assert.equal(calls.filter(call => call.path.endsWith('/session/stop')).length, 1, output.text);
    const starts = calls.filter(call => call.path.endsWith('/test/start'));
    const stops = calls.filter(call => call.path.endsWith('/test/stop'));
    assert.equal(starts.length, packagedConsumer ? 1 : 2, output.text);
    assert.equal(stops.length, packagedConsumer ? 1 : 2, output.text);
    if (correlationFailure) {
      assert.equal(applicationBaggage.length, 0, output.text);
      assert.match(output.text, /Unable to initialize browser request correlation/);
    } else {
      assert.ok(applicationBaggage.some(value => value.includes('test-operator-id=fixture-user')), output.text);
      if (!packagedConsumer) {
        assert.equal(scopeExitBaggage.length, 2, output.text);
        assert.ok(scopeExitBaggage.every(value => value === 'trace=fixture'), output.text);
      }
    }
    assert.equal(stops.filter(call => call.body.result === 'FAIL').length, correlationFailure ? 2 : intentionalFailure ? 1 : 0, output.text);
    if (parallel) assert.equal(new Set(starts.map(call => call.body.parallelId)).size, 2);
    const sessionStop = calls.findIndex(call => call.path.endsWith('/session/stop'));
    assert.ok(stops.every(call => calls.indexOf(call) < sessionStop));
    const publication = calls.findIndex(call => call.path.endsWith('/coverage/fixture-session'));
    if (uncertainStop || disablePublishing || correlationFailure) {
      assert.equal(publication, -1, output.text);
      if (uncertainStop || correlationFailure) assert.match(output.text, /automatic publication was blocked/);
      assert.ok(logLines.some(line => line.includes(disablePublishing && !uncertainStop && !correlationFailure
        ? 'disabled; skipping publication' : 'Automatic publication blocked')), output.text);
      assert.ok(!logLines.some(line => line.includes('Successfully published')), output.text);
    } else {
      assert.ok(publication > sessionStop);
      assert.equal(logLines.filter(line => line.includes('INFO Publishing coverage and test results to DTP...')).length, 1, output.text);
      assert.equal(logLines.filter(line => line.includes(publicationFailure
        ? 'ERROR Failed to publish coverage and results to DTP.' : 'INFO Successfully published coverage and results to DTP.')).length, 1, output.text);
    }
  } finally {
    await close(server);
    await close(external);
    await rm(directory, { recursive: true, force: true });
  }
}

test('real Chromium workers preserve correlation, cookies, redirects, and a single run-wide session', { timeout: 70_000 }, async () => {
  await browserRun(true);
});

test('security: browser correlation initialization failure blocks publication and stops the session', { timeout: 70_000 }, async () => {
  await browserRun(false, false, false, false, false, false, true);
});

test('a failed browser assertion still stops tests, stops the session, publishes, and fails the run', { timeout: 70_000 }, async () => {
  await browserRun(false, true);
});

test('publication failure fails the Playwright run even when browser assertions pass', { timeout: 70_000 }, async () => {
  await browserRun(false, false, true);
});

test('installed-package consumer type-checks and runs its own fixtures with coverage', { timeout: 180_000 }, async () => {
  await browserRun(false, false, false, true);
});

test('credentials require HTTPS unless insecure HTTP is explicitly enabled', () => {
  assert.throws(() => parseSettings(settingsText + `${prefix}ctp.auth.token=fixture-secret\n`), /requires HTTPS/);
  const settings = parseSettings(settingsText);
  assert.throws(() => new CoverageApiClient({ ...settings, token: 'fixture-secret' }), /requires HTTPS/);
  assert.throws(() => new CoverageApiClient({ ...settings, ctpUrl: 'https://user:secret@example.test/' }), /must not contain/);
  assert.throws(() => new CoverageApiClient({ ...settings, requestTimeoutMs: 2_147_483_648 }), /timer range/);
});

test('resolved credentials are hidden from serialization and client inspection', () => {
  const settings = parseSettings(settingsText.replace('http:', 'https:') + `${prefix}ctp.auth.token=fixture-secret\n`);
  assert.equal(settings.token, 'fixture-secret');
  assert.equal(Object.isFrozen(settings), true);
  assert.equal(JSON.stringify(settings).includes('fixture-secret'), false);
  assert.equal(JSON.stringify(new CoverageApiClient(settings)).includes('fixture-secret'), false);
});

test('security: duplicate session starts and publication calls never duplicate writes', async () => {
  const { client, calls } = mockClient([{ session: 'one' }, {}, {}, { status: 'PUBLISHED' }]);
  const started = await Promise.allSettled([client.startSession(), client.startSession()]);
  assert.equal(started.filter(result => result.status === 'fulfilled').length, 1);
  await client.stopSession();
  const published = await Promise.allSettled([client.publishResults(), client.publishResults()]);
  assert.equal(published.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(calls.length, 4);
});

test('security: test contexts cannot be forged, changed, replayed, or overlapped in serial mode', async () => {
  const { client, calls } = mockClient([{ session: 'one' }, {}, {}, {}]);
  await client.startSession();
  const context = await client.startTest('suite', 'case');
  assert.equal(Object.isFrozen(context), true);
  await assert.rejects(client.startTest('suite', 'overlap'), /overlapping/);
  await assert.rejects(client.stopTest({ ...context }, 'PASS'), /foreign/);
  await assert.rejects(client.stopSession(), /Finish active tests/);
  await client.stopTest(context, 'PASS');
  await assert.rejects(client.stopTest(context, 'PASS'), /already stopped/);
  await client.stopSession();
  assert.equal(calls.length, 4);
});

test('security: uncertain writes cannot be retried or published automatically', async () => {
  const { client, calls } = mockClient([{ session: 'one' }, {}, 503, {}]);
  await client.startSession();
  const context = await client.startTest('suite', 'case');
  await assert.rejects(client.stopTest(context, 'PASS'), /HTTP 503/);
  await assert.rejects(client.stopTest(context, 'PASS'), /unconfirmed/);
  await client.stopSession();
  await assert.rejects(client.publishResults(), /unconfirmed/);
  assert.equal(calls.length, 4);
});

test('security: transport messages cannot masquerade as safe internal errors', async () => {
  const client = new CoverageApiClient(parseSettings(settingsText), {
    fetch: (async () => { throw new Error('CTP fixture-secret'); }) as typeof fetch,
  });
  await assert.rejects(client.startSession(), error => error instanceof Error && !error.message.includes('fixture-secret'));
  await assert.rejects(client.startSession(), /unconfirmed/);
});

test('security: HTTPS refuses the global Node TLS bypass before sending a request', async () => {
  const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  let requests = 0;
  const client = new CoverageApiClient(parseSettings(settingsText.replace('http:', 'https:')), {
    fetch: (async () => { requests += 1; return Response.json({ session: 'one' }); }) as typeof fetch,
  });
  try {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    await assert.rejects(client.startSession(), /refuse NODE_TLS/);
    assert.equal(requests, 0);
  } finally {
    if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
  }
});

test('security: oversized configuration and malformed correlation headers are rejected', async () => {
  assert.throws(() => parseSettings('#'.repeat(65_537)), /64 KiB/);
  const { client, calls } = mockClient([{ session: 'one' }, { baggage: 'test-operator-id=bad\u0000value' }, {}]);
  await client.startSession();
  await assert.rejects(client.startTest('suite', 'case'), /invalid Baggage/);
  assert.equal(calls[2].body.result, 'INCOMPLETE');
});

test('security: a worker CTP failure blocks run-level publication while still stopping the session', { timeout: 70_000 }, async () => {
  await browserRun(false, false, false, false, true);
});

test('security: configuration reads are bounded, require UTF-8, and reject inherited environment references', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'coverage-bounded-settings-'));
  try {
    const path = join(directory, 'settings.properties');
    await writeFile(path, Buffer.alloc(65_537, 35));
    assert.throws(() => loadSettings(path), /64 KiB/);
    await writeFile(path, Buffer.from([0xc3, 0x28]));
    assert.throws(() => loadSettings(path), /valid UTF-8/);
    assert.throws(() => parseSettings(settingsText + `${prefix}ctp.auth.token=\${env_var:toString}\n`, {}), /Missing environment variable/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('security: caller mutation cannot redirect requests or replace snapshotted credentials', async () => {
  const settings = { ...parseSettings(settingsText), ctpUrl: 'https://first.example.test/em/', token: 'fixture-original' };
  let sentURL = '';
  let sentAuthorization = '';
  const client = new CoverageApiClient(settings, {
    fetch: (async (url, options) => {
      sentURL = String(url);
      sentAuthorization = (options!.headers as Record<string, string>).Authorization;
      return Response.json({ session: 'one' });
    }) as typeof fetch,
  });
  settings.ctpUrl = 'http://other.example.test/em/';
  settings.token = 'fixture-replaced';
  await client.startSession();
  assert.equal(new URL(sentURL).hostname, 'first.example.test');
  assert.equal(sentAuthorization, 'Bearer fixture-original');
});

test('properties template matches the nine current upstream Java integration property names', async () => {
  const template = await readFile(new URL('../coverage-integration.properties.example', import.meta.url), 'utf8');
  const names = [...template.matchAll(/^\s*#?\s*(parasoft\.coverage\.integration\.[^=\s]+)\s*=/gm)].map(match => match[1]);
  assert.deepEqual([...new Set(names)].sort(), [
    'ctp.url', 'ctp.envId', 'ctp.auth.username', 'ctp.auth.password',
    'ctp.auth.token', 'ctp.userId', 'dtp.sessionTag', 'dtp.publish', 'parallel.test.enabled',
  ].map(name => prefix + name).sort());
  const settings = parseSettings(template, { CTP_USERNAME: 'fixture-user', CTP_PASSWORD: 'fixture-password', CTP_USER_ID: 'fixture-operator' });
  assert.equal(settings.username, 'fixture-user');
  assert.equal(settings.userId, 'fixture-operator');
});

test('non-Java properties are rejected instead of silently reinterpreted', () => {
  for (const name of ['ctp.allowInsecureHttp', 'http.timeout.ms', 'publish.timeout.ms', 'publish.poll.interval.ms', 'ctp.envID']) {
    assert.throws(() => parseSettings(settingsText + `${prefix}${name}=true\n`, {}), /Unsupported coverage integration property/);
  }
});

test('TypeScript runtime controls remain separate from the Java properties contract', () => {
  const settings = parseSettings(settingsText + `${prefix}ctp.auth.token=fixture-token\n`, {
    PARASOFT_COVERAGE_ALLOW_INSECURE_HTTP: 'true',
    PARASOFT_COVERAGE_HTTP_TIMEOUT_MS: '1000',
    PARASOFT_COVERAGE_PUBLISH_TIMEOUT_MS: '5000',
    PARASOFT_COVERAGE_PUBLISH_POLL_INTERVAL_MS: '100',
  });
  assert.equal(settings.allowInsecureHttp, true);
  assert.equal(settings.requestTimeoutMs, 1000);
  assert.equal(settings.publishTimeoutMs, 5000);
  assert.equal(settings.pollIntervalMs, 100);
  assert.throws(() => parseSettings(settingsText, { PARASOFT_COVERAGE_ALLOW_INSECURE_HTTP: 'yes' }), /must be true or false/);
  assert.throws(() => parseSettings(settingsText, { PARASOFT_COVERAGE_HTTP_TIMEOUT_MS: '-1' }), /positive safe integer/);
});

test('upstream dtp.publish defaults to true and false prevents direct-client upload', async () => {
  assert.equal(parseSettings(settingsText, {}).publishEnabled, true);
  assert.throws(() => parseSettings(settingsText + `${prefix}dtp.publish=invalid\n`, {}), /must be true or false/);
  const { client, calls } = mockClient([{ session: 'one' }, {}], `${prefix}dtp.publish=false\n`);
  await client.startSession();
  await client.stopSession();
  await client.publishResults();
  assert.equal(calls.length, 2);
});

test('upstream dtp.publish=false preserves collection but skips Playwright teardown upload', { timeout: 70_000 }, async () => {
  await browserRun(false, false, false, false, false, true);
});

test('legacy publication environment override fails before any coverage request', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'coverage-publish-migration-'));
  const previousPath = process.env.PARASOFT_COVERAGE_SETTINGS;
  const previousPublish = process.env.PARASOFT_COVERAGE_PUBLISH;
  const previousFetch = globalThis.fetch;
  let requests = 0;
  try {
    const path = join(directory, 'settings.properties');
    await writeFile(path, settingsText);
    process.env.PARASOFT_COVERAGE_SETTINGS = path;
    process.env.PARASOFT_COVERAGE_PUBLISH = 'false';
    globalThis.fetch = (async () => { requests += 1; throw new Error('Unexpected request'); }) as typeof fetch;
    await assert.rejects(globalSetup({ workers: 1 } as FullConfig), /no longer supported/);
    assert.equal(requests, 0);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousPath === undefined) delete process.env.PARASOFT_COVERAGE_SETTINGS;
    else process.env.PARASOFT_COVERAGE_SETTINGS = previousPath;
    if (previousPublish === undefined) delete process.env.PARASOFT_COVERAGE_PUBLISH;
    else process.env.PARASOFT_COVERAGE_PUBLISH = previousPublish;
    await rm(directory, { recursive: true, force: true });
  }
});

test('security: untrusted session IDs cannot normalize coverage API paths', async () => {
  for (const session of ['.', '..', ' .. ', String.fromCharCode(0xd800)]) {
    const { client, calls } = mockClient([{ session }]);
    await assert.rejects(client.startSession(), /valid coverage session ID/);
    await assert.rejects(client.startSession(), /unconfirmed/);
    assert.equal(calls.length, 1);
    assert.throws(() => new CoverageApiClient(parseSettings(settingsText), { sessionId: session }), /session ID is invalid/);
  }
});

test('security: serial multi-user correlation rejects spoofed, duplicate, and malformed operator identities', async () => {
  for (const baggage of [
    'test-operator-id=other',
    'test-operator-id=operator, test-operator-id=other',
    'Test-Operator-Id=other, test-operator-id=operator',
    'trace=only',
    '\r\ntest-operator-id=operator',
    { 'test-operator-id': 'operator' },
  ]) {
    const { client, calls } = mockClient([{ session: 'one' }, { baggage }, {}], `${prefix}ctp.userId=operator\n`);
    await client.startSession();
    await assert.rejects(client.startTest('suite', 'case'), /Baggage/);
    assert.equal(calls[2].body.result, 'INCOMPLETE');
  }
});

test('security: a matching parallel member cannot hide a conflicting operator identity', async () => {
  const { client, calls } = mockClient([{ session: 'one' }, { baggage: '$parallel-conflict' }, {}], `${prefix}parallel.test.enabled=true\n${prefix}ctp.userId=operator\n`);
  await client.startSession();
  await assert.rejects(client.startTest('suite', 'case'), /does not identify/);
  assert.equal(calls[2].body.result, 'INCOMPLETE');
});

test('security: single-user sessions reject unexpected remote operator identities', async () => {
  const { client, calls } = mockClient([{ session: 'one' }, { baggage: 'test-operator-id=unrequested' }, {}]);
  await client.startSession();
  await assert.rejects(client.startTest('suite', 'case'), /does not identify/);
  assert.equal(calls[2].body.result, 'INCOMPLETE');
});

test('security: native CTP transport refuses credential-forwarding redirects', async () => {
  let targetRequests = 0;
  let sourceRequests = 0;
  const target = createServer((_request, response) => {
    targetRequests += 1;
    response.end('{}');
  });
  const source = createServer((_request, response) => {
    sourceRequests += 1;
    response.writeHead(307, { Location: targetURL });
    response.end();
  });
  const targetURL = await listen(target);
  try {
    const sourceURL = await listen(source);
    const settings = parseSettings(`${prefix}ctp.url=${sourceURL}/em/\n${prefix}ctp.envId=1\n${prefix}ctp.auth.token=fixture-secret\n`, { PARASOFT_COVERAGE_ALLOW_INSECURE_HTTP: 'true' });
    await assert.rejects(new CoverageApiClient(settings).startSession(), /request failed or timed out/);
    assert.equal(sourceRequests, 1);
    assert.equal(targetRequests, 0);
  } finally {
    await close(source);
    await close(target);
  }
});

test('security: malformed CTP JSON, UTF-8, and content types fail without reflecting response data', async () => {
  const invalidUTF8 = new Uint8Array([...Buffer.from('{"session":"'), 0xc3, 0x28, ...Buffer.from('"}')]);
  for (const response of [
    new Response('<html>fixture-secret</html>', { headers: { 'content-type': 'text/html' } }),
    new Response('{"session":"fixture-secret"', { headers: { 'content-type': 'application/json' } }),
    new Response(invalidUTF8, { headers: { 'content-type': 'application/json' } }),
    Response.json([{ session: 'fixture-secret' }]),
    Response.json(null),
  ]) {
    const client = new CoverageApiClient(parseSettings(settingsText), {
      fetch: (async () => response) as typeof fetch,
    });
    await assert.rejects(client.startSession(), error => error instanceof Error
      && /CTP returned/.test(error.message) && !error.message.includes('fixture-secret'));
  }
});

test('security: oversized CTP streams are cancelled at the response-size boundary', async () => {
  let cancelled = false;
  let produced = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      produced += 1;
      controller.enqueue(new Uint8Array(65_536));
    },
    cancel() {
      cancelled = true;
    },
  });
  const client = new CoverageApiClient(parseSettings(settingsText), {
    fetch: (async () => new Response(body, { headers: { 'content-type': 'application/json' } })) as typeof fetch,
  });
  await assert.rejects(client.startSession(), /1 MiB limit/);
  assert.equal(cancelled, true);
  assert.ok(produced <= 19, 'The unbounded response must not continue to be consumed.');
});

test('TLS option defaults to certificate verification and requires an explicit boolean opt-in', () => {
  assert.equal(parseSettings(settingsText, {}).ignoreHttpsErrors, false);
  assert.equal(parseSettings(settingsText, { PARASOFT_COVERAGE_IGNORE_HTTPS_ERRORS: 'true' }).ignoreHttpsErrors, true);
  assert.equal(parseSettings(settingsText, { PARASOFT_COVERAGE_IGNORE_HTTPS_ERRORS: 'false' }).ignoreHttpsErrors, false);
  assert.throws(() => parseSettings(settingsText, { PARASOFT_COVERAGE_IGNORE_HTTPS_ERRORS: 'yes' }), /must be true or false/);
  assert.throws(() => new CoverageApiClient({ ...parseSettings(settingsText), ignoreHttpsErrors: 'true' as unknown as boolean }), /must be a boolean/);
  assert.throws(() => parseSettings(settingsText + `${prefix}ctp.ignoreHttpsErrors=true\n`, {}), /Unsupported coverage integration property/);
});

async function createTlsMaterials() {
  const options = {
    algorithm: 'sha256',
    keySize: 2048,
    notBeforeDate: new Date(Date.now() - 60_000),
    notAfterDate: new Date(Date.now() + 86_400_000),
  };
  const ca = await selfsigned.generate([{ name: 'commonName', value: 'Coverage TLS Test CA' }], {
    ...options,
    extensions: [
      { name: 'basicConstraints', cA: true, pathLenConstraint: 0, critical: true },
      { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
    ],
  });
  const signer = { key: ca.private, cert: ca.cert };
  const valid = await selfsigned.generate([{ name: 'commonName', value: 'localhost' }], {
    ...options,
    ca: signer,
    extensions: [
      { name: 'basicConstraints', cA: false, critical: true },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }, { type: 7, ip: '127.0.0.1' }] },
    ],
  });
  const wrongHost = await selfsigned.generate([{ name: 'commonName', value: 'wrong.example.test' }], { ...options, ca: signer });
  return { ca, valid, wrongHost };
}

let tlsMaterials: ReturnType<typeof createTlsMaterials> | undefined;

async function tlsServer(listener: RequestListener, wrongHostname = false) {
  const material = await (tlsMaterials ??= createTlsMaterials());
  const leaf = wrongHostname ? material.wrongHost : material.valid;
  const server = createHttpsServer({ key: leaf.private, cert: leaf.cert }, listener);
  const url = new URL(await listen(server));
  url.protocol = 'https:';
  return { server, url: url.toString(), ca: material.ca.cert };
}

function tlsProperties(url: string): string {
  return `${prefix}ctp.url=${new URL('em/', url)}\n${prefix}ctp.envId=1\n${prefix}ctp.auth.token=fixture-token\n`;
}

test('security: TLS local opt-in works without changing verification for other clients', { timeout: 30_000 }, async () => {
  let requests = 0;
  const fixture = await tlsServer((request, response) => {
    requests += 1;
    assert.equal(request.headers.authorization, 'Bearer fixture-token');
    response.setHeader('Content-Type', 'application/json');
    if (request.url?.endsWith('/session/start')) response.end(JSON.stringify({ session: 'tls-session' }));
    else if (request.url?.includes('/coverage/') && request.method === 'GET') response.end(JSON.stringify({ status: 'PUBLISHED' }));
    else if (request.url?.endsWith('/test/stop') || request.url?.endsWith('/session/stop')) response.writeHead(204).end();
    else response.end('{}');
  });
  const previousBypass = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  try {
    const text = tlsProperties(fixture.url);
    await assert.rejects(new CoverageApiClient(parseSettings(text, {})).startSession(), /request failed or timed out/);
    assert.equal(requests, 0);
    const local = new CoverageApiClient(parseSettings(text, { PARASOFT_COVERAGE_IGNORE_HTTPS_ERRORS: 'true' }));
    assert.equal(await local.startSession(), 'tls-session');
    const context = await local.startTest('TlsSuite', 'localCertificate');
    await local.stopTest(context, 'PASS');
    await local.stopSession();
    await local.publishResults();
    assert.equal(requests, 6);
    await assert.rejects(new CoverageApiClient(parseSettings(text, {})).startSession(), /request failed or timed out/);
    assert.equal(requests, 6);
    assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, previousBypass);
  } finally {
    await close(fixture.server);
  }
});

async function verifiedTlsChild(wrongHostname: boolean) {
  let requests = 0;
  const fixture = await tlsServer((_request, response) => {
    requests += 1;
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ session: 'tls-session' }));
  }, wrongHostname);
  const directory = await mkdtemp(join(tmpdir(), 'coverage-trusted-ca-'));
  try {
    const caPath = join(directory, 'test-ca.pem');
    await writeFile(caPath, fixture.ca);
    const script = [
      "import assert from 'node:assert/strict';",
      `import { CoverageApiClient, parseSettings } from ${JSON.stringify(new URL('../dist/index.js', import.meta.url).href)};`,
      `const settings = parseSettings(${JSON.stringify(tlsProperties(fixture.url))}, {});`,
      'assert.equal(settings.ignoreHttpsErrors, false);',
      'const client = new CoverageApiClient(settings);',
      wrongHostname
        ? "await assert.rejects(client.startSession(), /request failed or timed out/);"
        : "assert.equal(await client.startSession(), 'tls-session');",
    ].join('\n');
    const result = await runNode(['--input-type=module', '-e', script], fileURLToPath(new URL('..', import.meta.url)), {
      ...process.env,
      NODE_EXTRA_CA_CERTS: caPath,
      NODE_TLS_REJECT_UNAUTHORIZED: undefined,
      PARASOFT_COVERAGE_IGNORE_HTTPS_ERRORS: 'false',
    });
    assert.equal(result.code, 0, result.text);
    assert.equal(requests, wrongHostname ? 0 : 1);
  } finally {
    await close(fixture.server);
    await rm(directory, { recursive: true, force: true });
  }
}

test('security: TLS accepts a trusted private CA with verification still enabled', { timeout: 30_000 }, async () => {
  await verifiedTlsChild(false);
});

test('security: TLS still rejects the wrong hostname even when its CA is trusted', { timeout: 30_000 }, async () => {
  await verifiedTlsChild(true);
});

test('security: TLS local opt-in does not follow credential-forwarding redirects', { timeout: 30_000 }, async () => {
  let redirectedRequests = 0;
  const target = createServer((_request, response) => {
    redirectedRequests += 1;
    response.end('{}');
  });
  const targetURL = await listen(target);
  const fixture = await tlsServer((_request, response) => {
    response.writeHead(307, { Location: targetURL });
    response.end();
  });
  try {
    const settings = parseSettings(tlsProperties(fixture.url), { PARASOFT_COVERAGE_IGNORE_HTTPS_ERRORS: 'true' });
    await assert.rejects(new CoverageApiClient(settings).startSession(), /HTTP 307/);
    assert.equal(redirectedRequests, 0);
  } finally {
    await close(fixture.server);
    await close(target);
  }
});

test('security: TLS local opt-in still times out while reading a stalled response body', { timeout: 15_000 }, async () => {
  let headersSent = false;
  const fixture = await tlsServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.flushHeaders();
    response.write('{"session":');
    headersSent = true;
  });
  try {
    const settings = parseSettings(tlsProperties(fixture.url), {
      PARASOFT_COVERAGE_IGNORE_HTTPS_ERRORS: 'true',
      PARASOFT_COVERAGE_HTTP_TIMEOUT_MS: '1000',
    });
    await assert.rejects(new CoverageApiClient(settings).startSession(), /request failed or timed out/);
    assert.equal(headersSent, true);
  } finally {
    await close(fixture.server);
  }
});

test('security: TLS local opt-in preserves the response-size limit', { timeout: 15_000 }, async () => {
  const fixture = await tlsServer((_request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end(Buffer.alloc(1_048_577, 120));
  });
  try {
    const settings = parseSettings(tlsProperties(fixture.url), { PARASOFT_COVERAGE_IGNORE_HTTPS_ERRORS: 'true' });
    await assert.rejects(new CoverageApiClient(settings).startSession(), /1 MiB limit/);
  } finally {
    await close(fixture.server);
  }
});

test('security: TLS local opt-in rejects protocol upgrades', { timeout: 15_000 }, async () => {
  const fixture = await tlsServer((_request, response) => {
    response.writeHead(101, { Connection: 'Upgrade', Upgrade: 'websocket' });
    response.end();
  });
  try {
    const settings = parseSettings(tlsProperties(fixture.url), { PARASOFT_COVERAGE_IGNORE_HTTPS_ERRORS: 'true' });
    await assert.rejects(new CoverageApiClient(settings).startSession(), /request failed or timed out/);
  } finally {
    await close(fixture.server);
  }
});

