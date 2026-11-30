# Security Notes

## Scope and Verification

Version 0.1.7 is a hardened example TypeScript integration for Playwright and the
Java Application Coverage Agent through CTP. It is not a security certification
or a claim that the code has no bugs or CVEs.

Latest recorded verification of stable version 0.1.6 on 2026-11-24:

- `npm run verify`: dependency audit succeeded and all 54 automated checks passed.
- The suite includes security regressions and nine TLS-focused checks, including
  real loopback HTTPS handshakes with temporary test certificates.
- Browser fixtures exercised Chromium and installed Microsoft Edge
  158.0.4370.33 on Windows, including parallel correlation, login redirects,
  cookie handling, scope exits, and publication failure/cleanup behavior.
- The generated release tarball was installed into a fresh consumer, type-checked,
  audited, and exercised against local mock application/CTP services.
- npm dependency audits reported zero known vulnerabilities for the resolved
  dependency trees at those checks. These results do not cover every code or
  deployment vulnerability.

These are recorded command outcomes, not a retained third-party certification.
Historical advisory-report JSON files are not present in the current checkout;
do not treat this document as providing downloadable scan reports. Regenerate
and retain audit evidence when required by your release process.

Automated security checks use synthetic credentials and local mock services.
They do not assess deployed CTP, DTP, Java agents, or the application itself.
No live endpoint probes, collection, or publication are part of this
documentation update. Firefox browser coverage is not validated or supported.

Dependency audit results are time-dependent and do not cover every possible
security defect. Node.js, the downloaded browser executable, operating systems,
the target application, CTP, DTP, and the coverage agent require their own updates
and assessments. Audit the consuming project's complete lockfile as well.

## Communication Security Sweep

The 2026-11-20 sweep reviewed package-owned request handling and exercised
synthetic attacks using local responses and loopback HTTP/application servers.
The findings below describe code hardening and repeatable regression evidence,
not an independent penetration test or a guarantee that attacks cannot occur.

| Boundary | Gap Addressed or Protection Verified |
| --- | --- |
| Remote CTP session identifiers | Dot-segment IDs that could change URL normalization, control characters, surrounding whitespace, and malformed Unicode are rejected for returned and attached sessions. Other supported opaque IDs remain URL-encoded. |
| Remote CTP baggage | Non-string/malformed values and conflicting, duplicate, unexpected, or incorrect operator identities are rejected; the affected started test is stopped as incomplete where possible. |
| Page-supplied baggage | Stale operator members and case variants are removed before the current CTP identity is inserted; unrelated tracing entries are preserved. |
| Application request paths | Both original and canonicalized paths must match the application scope. Tests include encoded and double-encoded traversal and actual parallel Chromium requests. |
| CTP response data | JSON objects and valid UTF-8 are required, content is not evaluated as code, errors do not reflect response data, and an oversized stream is cancelled at the response-size limit. |
| Redirected CTP requests | A real loopback HTTP 307 test verifies the native client does not follow a second destination, preventing that redirect from forwarding credentials or privileged requests. |

The client sends management calls to CTP. It does not implement the Java agent's
server or CTP's agent-management transport. Correlation headers accompany browser
requests to the instrumented application; that is a separate channel from CTP's
coverage-agent control and collection operations.

### Responsibilities by Connection

| Connection | Package Responsibility | Deployment Responsibility |
| --- | --- | --- |
| Test runner to CTP API | Validated destination/settings, bounded requests and responses, no redirect following, safe errors, and secure HTTPS defaults. | Trust the correct CA/hostname, protect CTP credentials, restrict environment permissions, and enforce approved egress destinations. |
| Browser to instrumented Java application | Scoped per-test baggage, conflict rejection, and isolation between test attempts. | Authenticate/authorize test traffic where needed, secure the application's HTTPS connection, and protect instrumented environments from untrusted traffic. |
| CTP to Java Application Coverage Agent | Not implemented or configured by this package. | Review version-specific supported agent authentication/TLS, restrict management/collection endpoints to the required trusted peers, and enforce network access controls. |
| CTP to DTP | Requests publication through CTP and checks the returned publication state. | Configure the correct DTP destination, transport trust, credentials, permissions, build/source mapping, and artifact handling in CTP/DTP. |

### Baggage Is Not Authentication

Anyone able to send an application request may be able to supply a `Baggage`
header. The value must not be treated as proof of a person's identity or as
permission to control coverage sessions. This package's validation protects its
own test correlation; it cannot prevent an unrelated client from forging headers
against a publicly reachable instrumented application. Do not expose agent
management ports to the public Internet, and restrict instrumented test traffic
to the intended users/runners and environment.

### Deployment Review Checklist

1. Use only approved test environments and a CTP account with the minimum needed
  environment/coverage permissions; avoid shared administrator credentials.
2. Use trusted HTTPS for authenticated CTP traffic. Keep the HTTP exception off
  outside isolated development; HTTP cannot prevent network eavesdropping or
  response tampering, regardless of client-side validation.
3. Identify the actual CTP/agent/DTP connection directions, addresses, and ports,
  then restrict them through the supported network and service-access controls.
  Verify authentication and TLS behavior using documentation for deployed versions.
4. Keep runner configuration and CI secrets protected from untrusted changes.
  Use a different coverage operator ID for each concurrent run or shard and do
  not disturb another user's session.
5. Patch CTP, DTP, the Java agent, Node.js, browsers, and the instrumented application;
  package dependency audits do not assess those binaries or services.
6. Protect reports and coverage artifacts against unauthorized access or changes.
  Review what data is retained and where it is published.
7. Obtain a separate bounded authorization before live endpoint probes, session
  creation, collection, publication, firewall changes, or agent configuration
  changes. No such operations were performed by this sweep.

## Secure Configuration

Use trusted HTTPS for the CTP API whenever credentials are configured. The client
validates settings even when constructed directly and refuses authenticated HTTP
unless `PARASOFT_COVERAGE_ALLOW_INSECURE_HTTP=true` is explicitly set in the runner environment.
That exception is for isolated development only: HTTP exposes credentials to
network observers. Do not enable it on shared or production networks.

Basic authentication encoding matches the Java integration's OkHttp default,
ISO-8859-1, rather than Node's default UTF-8 encoding. Characters outside that
charset use its replacement character as in the Java reference. Confirm account
character-set requirements with the CTP administrator. This compatibility detail
does not make Basic authentication safe without trusted HTTPS.

The properties file follows the nine keys in the current upstream Java settings
implementation. TypeScript-only transport/timeouts use separate environment
variables. Earlier non-Java properties are rejected with a migration error.
Use the upstream `parasoft.coverage.integration.dtp.publish=false` property to
disable DTP publication without disabling coverage collection. The obsolete
`PARASOFT_COVERAGE_PUBLISH` override is rejected before coverage startup so a
previous disabled-publication setting cannot be silently lost.

The application URL and CTP URL are independent. An application's local HTTP
endpoint does not require disabling HTTPS protections for CTP. The package does
not change machine-wide certificate settings and rejects HTTPS API requests when
`NODE_TLS_REJECT_UNAUTHORIZED=0`. Configure a trusted private CA, for example with
`NODE_EXTRA_CA_CERTS`, rather than disabling verification.

Use short-lived, least-privilege CTP credentials from an environment or CI secret
manager. Keep actual properties files out of source control and restrict file
permissions. Assign a different coverage operator ID to each concurrent run or
CI shard. Avoid shared operator IDs that could mix or control another session.

## Implemented Safeguards

### Console Logging

Console diagnostics support level filtering and optional per-client sinks without
changing CTP lifecycle/security checks or the nine shared properties. Logging is
included in version `0.1.7`; the retained `0.1.6` release archive is unchanged.

Logs use fixed messages and allowlisted scalar fields, not raw settings, request
headers/bodies, full URLs, response messages/bodies, test failure text, or transport
exception objects. Configured usernames, passwords, tokens, their URL-encoded
forms, and Basic authentication values are redacted from dynamic fields. Fields
are bounded and control characters are removed to limit terminal/log injection.
Synchronous and asynchronous sink failures are contained. Security warnings about
insecure TLS remain enabled independently of the selected logging level.

This is not a general-purpose secret detector: application credentials and secrets
unknown to the coverage client must not be embedded in test identifiers. Logs
can contain operator IDs and test names. Restrict their access and retention;
custom sink implementations remain the caller's responsibility.

### Browser Redirect Correlation

Version 0.1.6 installs Chromium CDP request handling on the default `page` fixture
before yielding it to the test. Each intercepted hop is scoped again: in-scope
requests receive the validated current CTP identity, and out-of-scope requests
have operator baggage removed while unrelated tracing is retained. Cookies and
POST-login redirects continue through the browser normally. CTP authentication
is not injected into application traffic.

Setup and interception failures fail the test and mark the run to block automatic
publication. Cleanup disables interception and detaches the CDP session. This
page-level safeguard requires Chromium for multi-user page correlation; other
engines fail explicitly. It does not promise redirect coverage for separately
created pages, popups, persistent contexts, or standalone API traffic.

Local regressions exercise parallel 303/307 login redirect chains, same-origin
path exits, cross-origin redirects, cookie preservation, and initialization
failure with session cleanup and publication blocked. No new Java properties or
global browser headers are introduced.

### Local TLS Exception

The default CTP HTTPS transport verifies certificate trust and hostnames using
Node.js's normal trust configuration. A private CA can be added with
`NODE_EXTRA_CA_CERTS` before starting the runner; this retains verification and
matches the Java client's trust-store-based approach conceptually.

`PARASOFT_COVERAGE_IGNORE_HTTPS_ERRORS=true` explicitly opts the built-in client
into a local-testing exception. It disables certificate-chain and hostname
verification only for requests to that client's configured CTP HTTPS origin.
The client emits a sanitized security warning, refuses redirects and protocol
upgrades, and retains request deadlines and body-size limits. It does not set a
global insecure TLS environment variable or change system trust, browser trust,
or another client's verified transport. A custom `fetch` callback controls its
own TLS behavior and is outside the built-in exception's implementation.

This is not an upstream Java property or a Java-library feature-parity claim.
The inspected Java CTP client has no equivalent switch. The nine shared Java
properties remain unchanged; this option is a separate TypeScript environment
variable or the programmatic `ignoreHttpsErrors` settings field.

Use the exception only for isolated local testing, never to validate a server's
TLS security. HTTPS encryption without authenticating the server does not stop
an active network attacker from impersonating CTP or stealing credentials.
The option is not restricted to the literal hostname `localhost`; the operator
must choose an approved isolated target. Restore the default after testing.
The existing rejection of `NODE_TLS_REJECT_UNAUTHORIZED=0` still applies, and the
HTTP credential exception remains independent.

TLS regressions generate a temporary CA and server certificates in memory using
the pinned dev-only `selfsigned` package with SHA-256. Only a public CA certificate
is written temporarily for a child-process trust test, then removed. Private keys
are not persisted in source or distributed. Tests prove normal trust rejection,
the opt-in, strict-client isolation, trusted-CA acceptance, hostname rejection,
redirect refusal, timeouts, response limits, and protocol-upgrade rejection.

### Other Protections

- Settings are validated at the public client boundary and copied into a frozen
  snapshot so caller mutation cannot replace the destination or credentials.
- Credentials remain readable by the integration but are non-enumerable in
  resolved settings. The client keeps its settings in a JavaScript private field.
  Ordinary JSON serialization and inspection do not expose the credential fields.
- Properties files are read with a 64 KiB bound and require valid UTF-8. Parser
  errors do not echo their content, and environment substitution ignores inherited
  object properties.
- IDs, authentication fields, metadata, timers, and returned correlation headers
  have runtime validation and size/control-character limits.
- Returned session IDs cannot be dot-only path segments, and operator identities
  must be unique and match the requested correlation context in multi-user mode.
- API requests have finite timeouts, refuse redirects, and bound response bodies
  to 1 MiB. Nonempty responses require a JSON content type, valid UTF-8, and an
  object payload.
- Transport exceptions and CTP response bodies are not echoed in public errors.
- Lifecycle transitions reject duplicate or concurrent start, stop, and publish
  operations. Serial tests cannot overlap, and contexts are immutable, client-owned,
  and single-use for successful test-stop operations.
- Unconfirmed lifecycle writes are not automatically replayed. Direct-client
  publication is blocked when test state is unknown.
- Playwright workers propagate coverage integration failures using an empty,
  exclusive-created temporary marker. Teardown attempts session cleanup but does
  not publish when such a marker exists. Ordinary test assertions can still produce
  published `FAIL` results.
- Browser correlation is limited to the configured application scope and does
  not follow cross-origin redirects with package-injected baggage. Unrelated
  tracing baggage is preserved, encoded traversal is excluded from automatic
  correlation, page-supplied operator aliases are removed, and service workers
  are blocked. Out-of-scope requests are not blocked by this library.
- Dependencies are pinned to the tested versions, and the package uses a top-level
  distribution allowlist. This is not a file-by-file secret filter; see the
  packaging limitation below before distributing a tarball.

## Known Packaging Limitation

The release builder recursively copies the examples directory into its staging
area. Git ignore rules do not automatically protect that copy. Local files such
as an examples `.env`, credential properties, or private certificates may enter
the release even when they are ignored by Git. An isolated probe previously
demonstrated ignored-file inclusion using a synthetic `.env` sentinel.

This limitation has not been fixed. The archive checks are not comprehensive
secret detection and must not be described as guaranteeing credential exclusion.
Build from a clean source checkout without local secrets, inspect the actual
tarball contents, and run an appropriate secret scan before distributing it.
A strict per-file release allowlist remains recommended.

## Operational Limits

This library executes inside a trusted test runner, not a sandbox. Test code,
custom transports, dependency code, or an administrator with access to that
process can read its environment and credentials. Non-enumerable/private fields
reduce accidental disclosure; they do not defend against malicious code in the
same process.

The caller controls CTP and application URLs. Use approved hosts and network
egress rules. A root application URL scopes its entire origin. Custom routes,
custom browser contexts, APIRequestContext traffic, WebSockets, cache behavior,
and service workers need the integration considerations in the README.

Process termination or machine/network failure may leave CTP state unconfirmed
and temporary marker directories behind. Inspect the intended session in CTP
before manually retrying lifecycle commands or publishing. The client guards are
process-local and are not a distributed lock against other tools or test runners.

Reports, traces, screenshots, and CTP data can contain application information
and correlation identifiers. Restrict artifact access and retention. Do not put
passwords, tokens, session dumps, or raw response bodies in public issues.

## Repeatable Checks

```sh
npm ci --ignore-scripts
npm run verify
npm run build:release
tar -tzf releases/coverage-integration-typescript.tgz
```

Use `npm run security:audit` for the advisory check or `npm run test:security` for
the focused code regressions. Keep the lockfile in source control and review
dependency changes rather than blindly accepting new releases. Repeat audits
regularly; the clean result above is a dated observation, not a permanent state.

The archive listing is a manual review aid, not an automated secret scan.
The release's SHA-256 checksum detects content changes when compared with a
trusted checksum; it does not certify safe contents or publisher identity.

Report suspected issues privately to the package maintainer with a minimal
reproduction and sanitized environment details. Do not include live credentials
or perform coverage operations against environments you are not authorized to use.
