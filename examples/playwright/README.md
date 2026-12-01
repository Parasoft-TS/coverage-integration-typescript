# Integrate the Playwright Example

These files demonstrate adding Parasoft coverage to an existing ES-module
TypeScript Playwright project. This folder is not a standalone npm project.
ParaBank must already be running with its coverage agent online in CTP.

## 1. Install the Library

Run these commands from your test project's root, not this example folder:

```sh
npm install --save-dev /path/to/coverage-integration-typescript.tgz
npx playwright install chromium
npm ls coverage-integration-typescript
```

The filename has no version suffix; the package still contains an npm version.

## 2. Configure CTP

Create `coverage-integration.properties` in your test project's root using the
[properties template](../../coverage-integration.properties.example). Set your
CTP base URL, environment ID, authentication, and coverage operator as described
in [Coverage Configuration](../../README.md#coverage-configuration).

Replace `${env_var:...}` placeholders with actual values, or supply every
referenced variable through your terminal or CI. Keep credentials out of Git.
This minimal example does not load `.env` automatically; an existing project
may provide its own dotenv setup.

Set `parasoft.coverage.integration.dtp.publish=true` to publish through CTP to
its configured DTP destination, or `false` to collect without publishing.

## 3. Merge the Playwright Wiring

Installing the package alone does not enable coverage. You must register its run-level setup hook and use its coverage-aware `test` fixture. The hook manages the CTP session and publication for the run; the fixture starts/stops each test, records its outcome, and adds browser coverage correlation. You do not write manual session API calls.

### 3.1. Register the Setup Hook

Open your test project's Playwright configuration. Add the `fileURLToPath` import, the `globalSetup` entry, and `workers: 1` shown below. Merge these entries into your existing configuration instead of replacing the file; retain your test directory, projects, reporters, timeouts, and other options.

```typescript
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

export default defineConfig({
  workers: 1,
  globalSetup: fileURLToPath(
    import.meta.resolve('coverage-integration-typescript/global-setup'),
  ),
  use: {
    baseURL: process.env.BASE_URL,
  },
});
```

The setup implementation is already in the installed package; you do not create a new setup file for this entry. Keep your existing `use.baseURL` if it is already configured, or set `BASE_URL` as shown in step 4. This is the application's starting page, not the CTP URL. Keep any other existing `use` options when adding or editing `baseURL`.

If you already have `globalSetup`, do not overwrite it or add a duplicate key. Compose the existing setup with the coverage hook, preserving both their setup work and any returned teardown functions. Keep any existing `globalTeardown` as well. The configuration above assumes no existing setup hook; projects with one need to merge its lifecycle deliberately.

One worker is the safe serial default, not a library limitation. Use [playwright.config.ts](playwright.config.ts) as a reference and see [Demonstrate Parallel Coverage](#5-demonstrate-parallel-coverage) before increasing the worker count.

### 3.2. Choose a Shared Fixture

Use one of the following approaches, depending on whether your project already defines custom fixtures.

**No custom fixtures:** create a shared fixture module, such as `tests/fixtures.ts`, that exports the package's coverage-aware fixtures:

```typescript
export { test, expect } from 'coverage-integration-typescript/playwright';
```

**Existing custom fixtures:** keep the module that currently defines them and wrap its exported `test` with the coverage integration. For example, if `tests/project-fixtures.ts` already exports your application's fixtures, create or update `tests/fixtures.ts` like this:

```typescript
import { test as projectTest } from './project-fixtures.js';
import { PlaywrightCoverageIntegration } from 'coverage-integration-typescript/playwright';

export const test = PlaywrightCoverageIntegration.extend(projectTest);
export { expect } from './project-fixtures.js';
```

Replace `./project-fixtures.js` with your existing fixture module's path. This example assumes that module also exports `expect`; otherwise export `expect` from `@playwright/test`. Preserve any custom matchers your project already uses. Do not import `projectTest` from the same file you are editing, because that would create a circular import.

The supplied [tests/fixtures.ts](tests/fixtures.ts) demonstrates this second approach by defining a sample `projectLabel` fixture and passing its `projectTest` to `PlaywrightCoverageIntegration.extend`. Your own fixtures can take its place. The `projectLabel` fixture and its assertion in [tests/parabank.spec.ts](tests/parabank.spec.ts) only demonstrate that custom fixtures remain available; omit both if you do not need that demonstration.

### 3.3. Update Each Covered Test's Import

In every test file that should report coverage, replace the standard `@playwright/test` import, or the old custom fixture import, with your coverage-aware shared module:

```typescript
import { test, expect } from './fixtures.js';
```

Adjust the relative path for tests in subdirectories. The `.js` extension follows this example's TypeScript module conventions and refers to the shared `fixtures.ts` source file. Keep your existing test actions and assertions; they do not need coverage API calls.

Do not keep a separate base Playwright `test` import in a covered test file, since tests declared with it bypass the coverage fixture. Before running, confirm that the configuration registers `globalSetup`, every intended test imports the shared fixture, and the CTP properties and application URL from steps 2 and 4 are available. Then run the normal Playwright command in step 4.

## 4. Set the Application URL and Run

In CMD, replace the example URL with your complete ParaBank starting page:

```bat
set "BASE_URL=https://parabank.example.test/parabank/index.htm"
set "PARASOFT_COVERAGE_LOG_LEVEL=debug"
npx playwright test
```

In PowerShell, set the same values with `$env:BASE_URL = 'https://parabank.example.test/parabank/index.htm'`
and `$env:PARASOFT_COVERAGE_LOG_LEVEL = 'debug'`, then run `npx playwright test`.
Use trusted HTTPS certificates; clear any global `NODE_TLS_REJECT_UNAUTHORIZED=0`
override as described in [HTTPS Configuration](../../README.md#https-configuration).

This smoke test checks ParaBank's page, not login, so it needs no ParaBank account.
The setup and fixtures automatically start/stop real CTP sessions and tests and,
when enabled, publish results. This wiring is always active; it does not use the
separate starter project's `COVERAGE_ENABLED` switch or `test:coverage` scripts.

Normal logs use `info`; `debug` adds per-test and publication diagnostics. Verify
the intended Java coverage in CTP/DTP; a passing browser test alone is insufficient.

## 5. Demonstrate Parallel Coverage

Parallel coverage requires **CTP 2026.2 or later**, compatible **multi-user coverage
agents**, and a configured CTP coverage operator ID. Keep one operator ID for the
workers in a single run; use different operator IDs for separate simultaneous runs
or CI shards.

In your test project's properties file, update these settings rather than adding
duplicate entries:

```properties
parasoft.coverage.integration.ctp.userId=${env_var:CTP_USER_ID}
parasoft.coverage.integration.parallel.test.enabled=true
```

With the application URL and authentication already configured, run this in
PowerShell from your test project's root:

```powershell
$env:CTP_USER_ID = 'playwright-parallel-demo'
npx playwright test --workers=4 --fully-parallel --repeat-each=4
```

In CMD, use `set "CTP_USER_ID=playwright-parallel-demo"` instead of the PowerShell
assignment, then run the same Playwright command. The command overrides the
example's `workers: 1` for this invocation. This example contains one test;
`--repeat-each=4` creates four executions so it can demonstrate up to four workers.
For your own suite, omit the repeat flag unless you actually want repeated tests.

For a permanent parallel configuration, set `workers: 4` and `fullyParallel: true`
in your existing Playwright config, retaining `globalSetup` and the shared fixture
imports. By default, Playwright can run different test files concurrently;
`fullyParallel` also allows tests within a file to run concurrently. Make sure
your own tests do not depend on execution order or share conflicting test data.

The integration generates per-test parallel correlation IDs automatically. Check
CTP/DTP for independently attributed test coverage, not just passing browser tests.
Multiple workers with parallel coverage disabled are rejected during setup; missing
CTP parallel correlation also fails rather than silently collecting mixed coverage.
To return to serial execution, remove the demo flags, keep `workers: 1`, and set
`parasoft.coverage.integration.parallel.test.enabled=false`.
