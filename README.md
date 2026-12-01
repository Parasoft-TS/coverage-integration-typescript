# Parasoft Application Coverage for TypeScript Playwright Tests

Coverage Integration reports test execution and Java application coverage to Parasoft Continuous Testing Platform (CTP). CTP publishes results to its configured Parasoft DTP destination.

Supported integration: **Playwright Test for TypeScript**. The Java application is measured by the Parasoft Application Coverage Agent; this package does not instrument TypeScript or install the Java agent. It is distributed as a standard npm tarball (`.tgz`), rather than through a public registry.

As an end user, your workflow is:

1. Install the supplied npm tarball directly in your Playwright test project.
2. Configure `coverage-integration.properties` for your CTP environment.
3. Update Playwright once: add the package's setup hook to your configuration and change the test import in the tests to be covered.
4. Run your normal Playwright test command. Collection and publication are automatic.

You do not write a setup implementation, start sessions yourself, or run a separate publishing command. The Java agent and CTP/DTP environment must already be prepared as described under [Requirements](#requirements).

## Table of Contents

- [Requirements](#requirements)
- [Build the Release (Maintainers)](#build-the-release-maintainers)
- [Installation](#installation)
- [Coverage Configuration](#coverage-configuration)
- [Playwright Integration](#playwright-integration)
- [Bundled Example](#bundled-example)
- [Running Tests and Reporting Coverage](#running-tests-and-reporting-coverage)
- [Logging](#logging)
- [HTTPS Configuration](#https-configuration)
- [Browser Support](#browser-support)

## Requirements

- Node.js 22.18.0 or newer, npm, TypeScript, and an ES-module Playwright Test project. Supported `@playwright/test` versions are `>=1.56.0 <2`; validation used Playwright 1.65.1.
- A Java application running with a compatible coverage agent, online in the intended CTP environment. See the [Jtest Application Coverage guide](https://docs.parasoft.com/display/JTEST20262/Application+Coverage) for application-server setup.
- A CTP account with permission to control coverage sessions and, when enabled, publish results. CTP must have the intended DTP reporting destination and application build/source configuration.
- Network access from the test runner to CTP and the application. HTTPS certificate trust is configured independently for Node.js, the browser, and the Java agent.

Agent settings and DTP build/coverage-image configuration are separate from this npm package. Do not add them to the integration properties below.

## Build the Release (Maintainers)

From this library's source project directory, not your Playwright test project, first install the locked dependencies including development tools, then build the release:

Prerequisites are Node.js 22.18.0 or newer, npm, and `tar` available on `PATH`. Recent Windows installations include `tar.exe`; Linux systems need their distribution's `tar` package. On Windows PowerShell, use `npm.cmd` if script execution policy blocks `npm`.

Use a writable working directory that allows compiler executables to run. The native TypeScript compiler cannot run from a Linux filesystem mounted with `noexec`.

```sh
npm ci --include=dev
npm run build:release
```

The TypeScript compiler is a local development dependency; installing Node.js alone is not sufficient. A source checkout does not require an existing release tarball or a dependency on `coverage-integration-typescript` itself. If your copy has no lockfile, use `npm install --include=dev` instead of `npm ci --include=dev`. Consumers installing the compiled tarball do not need to build this source project.

This creates `releases/coverage-integration-typescript.tgz` and `releases/SHA256SUMS.txt`, with no version subdirectory. Share the tarball; users install it directly with npm as described under [Installation](#installation).

The release command clean-compiles the current source and packages the resulting library. Version `0.1.7` includes console logging. Checksums cover the generated tarball and any retained stable release tarballs. `npm run build` compiles the same source without creating the tarball.

Build and packaged-logging verification passed on 2026-12-01 on Windows x64 with Node.js 26.13.1 and Debian Linux x64 with Node.js 22.18.0 in a container. Each check started without installed dependencies or a prebuilt release, built the tarball, passed seven logging tests, and verified debug console output from a fresh tarball installation using mocked CTP responses. This verifies building and packaged logging, not Linux browser execution or live Java coverage/DTP publication. macOS has not been verified.

## Installation

Obtain `coverage-integration-typescript.tgz` from your package maintainer. It contains the compiled JavaScript, TypeScript declarations, package metadata, this guide, security notes, properties template, and examples. Consumers do not need to extract the archive or build the library.

From that test project's root, install it directly without extracting it:

```sh
npm install --save-dev ./path/to/coverage-integration-typescript.tgz
npx playwright install chromium
```

On Windows, use `npm.cmd`/`npx.cmd` if PowerShell blocks script shims, and activate your Node.js version manager in the terminal if needed. On Linux, provisioning may also require `npx playwright install --with-deps chromium` with appropriate permissions.

Keep your project's lockfile and make the tarball available at its recorded path on other workstations and CI runners, for example under `vendor/` in your test repository. Use `npm ci` for clean installs. No `--install-links` flag is needed.

The tarball filename is fixed. `SHA256SUMS.txt` identifies the exact build, not the semantic version; `npm ls` shows the installed version from the embedded package metadata. When replacing the tarball, rerun the install command and commit the updated lockfile with it. `npm ci` uses the locked integrity value, not automatically the latest tarball contents.

## Coverage Configuration

Create `coverage-integration.properties` in the test project's working directory. Use the installed [properties template](coverage-integration.properties.example) as a reference without overwriting an existing configuration:

```properties
parasoft.coverage.integration.ctp.url=${env_var:CTP_URL}
parasoft.coverage.integration.ctp.envId=${env_var:CTP_ENVID}
parasoft.coverage.integration.dtp.sessionTag=playwright-application-coverage
parasoft.coverage.integration.dtp.publish=true
parasoft.coverage.integration.ctp.auth.username=${env_var:CTP_USERNAME}
parasoft.coverage.integration.ctp.auth.password=${env_var:CTP_PASSWORD}
parasoft.coverage.integration.ctp.userId=${env_var:CTP_USER_ID}
parasoft.coverage.integration.parallel.test.enabled=false
```

These property names match the current Java integration. Use the CTP application base URL, such as `https://ctp.example.test/em/`, not its `/welcome` page, and the environment ID containing your application's agent. Boolean values must be exactly `true` or `false`.

Set the environment variables referenced by `${env_var:...}` before running tests, or replace the references with your configured values. These names are example variable names; the library does not load `.env` files automatically.

For bearer authentication, replace both Basic authentication properties with:

```properties
parasoft.coverage.integration.ctp.auth.token=${env_var:CTP_TOKEN}
```

For single-user agents, remove `ctp.userId`, keep one worker, and avoid competing sessions in that environment. Multi-user operator IDs may contain letters, digits, `.`, `_`, `~`, or `-`, up to 256 characters. The operator is a coverage identifier, not necessarily the CTP login username.

Set `dtp.publish=false` to collect without publishing. Collection still starts and stops real CTP sessions and tests; it is not a read-only mode. Keep the actual properties file and credentials out of source control. Application login credentials are separate from CTP credentials. Publication defaults to `true` when the property is omitted.

## Playwright Integration

This is the one-time "update Playwright" step. It has two required changes.

**Configuration:** add the `globalSetup` entry below to your existing Playwright configuration. It points to code already included in the installed package; you do not create or invoke a setup function yourself. Keep your existing projects, reporters, test paths, and application URL configuration:

```typescript
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

//Add/Replace baseURL for Application Under Test
const baseURL = process.env.BASE_URL;

if (!baseURL) throw new Error('Set BASE_URL to the application starting page.');

export default defineConfig({
  workers: 1,
  globalSetup: fileURLToPath(
    import.meta.resolve('coverage-integration-typescript/global-setup'),
  ),
  use: { baseURL },
  projects: [
    { name: 'chromium', use: { browserName: 'chromium' } },
    { name: 'edge', use: { browserName: 'chromium', channel: 'msedge' } },
  ],
});
```

`BASE_URL` is the tested application's complete starting page, not the CTP URL. No application context path is appended automatically. `${env_var:...}` is properties-file syntax; TypeScript configuration uses `process.env` instead.

The example defines two browser projects. Keep both to test both browsers, or remove the entry you do not need. Microsoft Edge must already be installed. See [Browser Support](#browser-support) for commands that select one project.

If your project already has global setup, preserve it and compose both hooks, including their cleanup, rather than overwriting it.

**Tests:** in each test file to be covered, replace the standard Playwright import:

```typescript
import { test, expect } from 'coverage-integration-typescript/playwright';
```

Keep your existing test actions and assertions. The setup and fixtures manage session start/stop, per-test correlation, outcomes, and publication automatically. Both the configuration entry and the test import are required; installing the tarball alone does not enable collection. For custom fixtures, use `PlaywrightCoverageIntegration.extend(projectTest)` as shown in the [fixture example](examples/playwright/tests/fixtures.ts).

Start with one worker. Parallel coverage requires CTP 2026.2 or later, compatible multi-user agents, and `parasoft.coverage.integration.parallel.test.enabled=true` before increasing the Playwright worker count. Use different operator IDs for separate runs or CI shards.

## Bundled Example

The [Playwright example guide](examples/playwright/README.md) walks through installing the versionless tarball, configuring CTP and the application URL, merging the setup hook, importing the shared fixtures, and enabling debug logs. These files belong in an existing ES-module Playwright project; the example folder is not a standalone npm project. No manual coverage API calls are needed.

## Running Tests and Reporting Coverage

Once the steps above are complete, run your usual Playwright command from the test project's working directory, for example:

```sh
npx playwright test
```

The integration starts one CTP session, starts/stops each test, records its outcome, stops the session, and, when enabled, publishes and polls until CTP reports `PUBLISHED`. Keep the application and agent running until teardown finishes. These commands perform real collection/publication, not an offline configuration check. No separate coverage or publishing command is needed when `parasoft.coverage.integration.dtp.publish=true`.

Verify both destinations:

- Playwright HTML/JUnit reports show browser test outcomes and failure artifacts.
- CTP/DTP results must show the intended environment, operator, session tag, application build and nonzero Java coverage attributed to the expected tests.

A passing browser test alone does not prove Java coverage was collected. The library does not upload Playwright's HTML report or configure DTP for you. Coverage API/correlation failures block automatic publication. Inspect CTP before retrying an operation whose remote outcome is uncertain.

## Logging

Console logging is available in version `0.1.7`. Consumers of `0.1.6` must install the new tarball to use it.

Every release build includes the logging implementation; there is no separate debug tarball or debug-build flag. Set the log level in the test runner's environment when running tests, not when building the library.

Console logging defaults to `info`: session start/stop, publication start/success, and disabled publication are visible. Failures, blocked publication, and warnings are also reported. Set `PARASOFT_COVERAGE_LOG_LEVEL` to `debug`, `info`, `warn`, `error`, or `off`. Debug adds test identifiers/results, authentication mode, sanitized request operations/HTTP status, and intermediate publication status.

CMD:

```bat
set "PARASOFT_COVERAGE_LOG_LEVEL=debug"
npx playwright test
```

PowerShell:

```powershell
$env:PARASOFT_COVERAGE_LOG_LEVEL = 'debug'
npx playwright test
```

Bash (Linux):

```sh
export PARASOFT_COVERAGE_LOG_LEVEL=debug
npx playwright test
```

The setting applies to setup and Playwright workers. It is an environment variable, not a coverage property; this library does not load `.env` itself. The levels and lifecycle events follow the Java integration, but Node console formatting and configuration replace SLF4J. Existing TLS security warnings remain independent of the log level, including `off`.

Direct API users may pass `logLevel` and a `logSink(level, message)` callback to the client constructor or as the second argument to `createFromSettings`. Explicit levels override the environment. Sink exceptions/rejections do not interrupt collection or cleanup. Custom sinks are local to their client, not automatically forwarded to Playwright workers.

Logs omit credentials, authorization headers, full URLs/query strings, raw response bodies, and test failure messages. Configured credentials are redacted from dynamic fields; control characters are removed and fields are bounded. Debug logs still contain test names and coverage operator IDs, so keep them private and avoid embedding application credentials or other secrets in test names.

## HTTPS Configuration

CTP and application URLs can independently use HTTP or HTTPS. For normal use, keep certificate verification enabled. To trust an approved private CA, set `NODE_EXTRA_CA_CERTS` to its public PEM certificate before starting Node.js.

Browser `ignoreHTTPSErrors` and JVM trust settings do not configure the Node client's certificate trust.

For isolated local testing only, `PARASOFT_COVERAGE_IGNORE_HTTPS_ERRORS=true` disables certificate/hostname verification for the built-in CTP HTTPS client and emits a security warning. Restore verification afterward.

Credentials over HTTP require the separate `PARASOFT_COVERAGE_ALLOW_INSECURE_HTTP=true` exception and are not encrypted.

These are runtime environment variables, not additional Java properties.

The global `NODE_TLS_REJECT_UNAUTHORIZED=0` bypass is always refused for CTP HTTPS, even with the scoped exception. Clear it in the same terminal:

```bat
set "NODE_TLS_REJECT_UNAUTHORIZED="
```

See [SECURITY.md](SECURITY.md) for security details.

## Browser Support

**Note:** Firefox is not supported because it has not been browser-tested.

Version 0.1.6 includes automatic redirect correlation for the default Chromium `page` fixture. Login redirects retain the current test's coverage identity; requests leaving the configured application scope have that identity removed. No project-specific redirect fixture or additional properties are needed.

Automatic multi-user page correlation requires the Chromium engine. Microsoft Edge 158.0.4370.33 was validated on Windows on 2026-11-24 using version 0.1.6: all 54 library checks passed with the browser fixtures and a fresh installed-package consumer using the `msedge` channel. Browser application/CTP traffic used local mocks; this was not a live Java coverage or DTP publication run.

### Select a Browser

With the named projects in the [configuration example](#playwright-integration), run bundled Chromium:

```sh
npx playwright test --project=chromium
```

Run installed Microsoft Edge:

```sh
npx playwright test --project=edge
```

Run both configured browsers:

```sh
npx playwright test
```

Each project runs the selected tests. With `workers: 1`, they run serially in the same coverage session and their test identifiers include the project name. These commands collect and publish according to the same properties file.

| Browser | Playwright project settings | Package validation |
| --- | --- | --- |
| Bundled Chromium | `browserName: 'chromium'`, no channel | Validated. Install with `npx playwright install chromium`. |
| Microsoft Edge | `browserName: 'chromium', channel: 'msedge'` | Validated with installed Edge on Windows. No additional proxy or proxy-certificate setup. |
| Google Chrome | `browserName: 'chromium', channel: 'chrome'` | Chromium-based, but not separately validated with this package. Requires installed Chrome. |

Browser selection belongs in Playwright configuration, not in coverage properties. The existing default is unchanged unless you edit your own browser projects or channel. Do not install or replace system browsers just to use this package without approval.

The current automatic safeguard supports Chromium-based browsers. Internet Explorer and Edge IE mode are not supported by Playwright. Separately created pages and popups require their own redirect-attribution validation.

Automatic correlation is scoped to the application's origin/context path. Custom/persistent contexts, standalone API requests, WebSockets, and other origins need explicit integration. Routing disables browser cache and blocks service workers. This is a Playwright integration, not a port of the Java project's other framework adapters.
