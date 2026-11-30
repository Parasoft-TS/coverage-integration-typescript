# Integrate the Playwright Example

These files demonstrate adding Parasoft coverage to an existing ES-module
TypeScript Playwright project. This folder is not a standalone npm project.
ParaBank must already be running with its coverage agent online in CTP.

## 1. Install the Library

Place the supplied `coverage-integration-typescript.tgz` under your project's
`vendor/` folder and verify its hash against the supplied `SHA256SUMS.txt`.
Run these commands from your test project's root, not this example folder:

```sh
npm install --save-dev ./vendor/coverage-integration-typescript.tgz
npx playwright install chromium
npm ls coverage-integration-typescript
```

The filename has no version suffix; the package still contains an npm version.
Commit the tarball, manifest, and lockfile. After replacing the tarball, rerun
the install command and commit the updated lockfile. Use `npm ci` for clean installs.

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

Use [playwright.config.ts](playwright.config.ts) as a reference for adding the
package's `globalSetup` hook and `workers: 1` to your existing configuration.
Keep your application's URL, projects, reporters, and any existing setup/cleanup.
See [Playwright Integration](../../README.md#playwright-integration) for the hook.

Use [tests/fixtures.ts](tests/fixtures.ts) to extend your project's fixtures with
`PlaywrightCoverageIntegration.extend(projectTest)`. Import `test` and `expect`
from that shared fixture in each test to be covered, as
[tests/parabank.spec.ts](tests/parabank.spec.ts) does. Do not bypass it by importing
the base Playwright `test`. Adapt the demonstration `projectLabel` fixture and
assertion together, or omit both when merging into your own tests.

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
