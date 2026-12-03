# Agent plan: standard Docker-managed credentials for Pi

## Purpose and baseline

Replace this kit's real-token exposure and sandbox-local refresh with Docker
Sandboxes' standard credential substitution, using one global service secret
stored through `sbx secret`. Keep ChatGPT/Codex OAuth subscription access; do not
switch to OpenAI API-key authentication or billing.

This is an implementation handoff, not an end-to-end implemented feature. Original auth
investigation: commit `6995eb270819869f8504b360e183f513502c54d2`, kit 0.9.0, Pi 1.7.0.
Plan refreshed against `d05dad1155b76cba5046e9e5bde1cc07dcdfe542` (same versions),
including the in-process classifier in `da61845` and dependency fixes in `d05dad1`.
The request-path probes below remain offline evidence from the original
investigation, not newly verified Docker substitution or host integration.
Read `AGENTS.md` and the parent sandbox instructions before starting. Recheck
versions and working-tree changes; do not assume the baseline is still current.

## Agreed requirements

- Use Docker's service-based `sbx secret` flow and native credential approvals.
  Prefer one global `openai-codex` service, not per-project/per-sandbox secrets.
- On Linux, use Docker's Secret Service backend (GNOME Keyring/KDE Wallet).
  Docker can fall back to permission-protected disk storage when Secret Service
  is unavailable. Verify the backend; do not silently claim keychain storage.
- Codex owns `${CODEX_HOME:-$HOME/.codex}/auth.json`, login, refresh, and refresh
  token rotation. Read that file without changing it or invoking a new refresh.
- Before Pi launch, synchronize the current access token into the shared Docker
  secret through stdin. No intermediate credential JSON file is necessary.
- Never copy/mount the original credential file into a sandbox. Neither real
  access tokens nor refresh tokens should enter Pi, child processes, session
  queues, project files, generated kits, or diagnostic output.
- Account ID and expiration may be supplied separately as minimal metadata;
  they are not bearer credentials, but still deserve privacy and consistency.
- Keep Docker in charge of request interception, secret retrieval, header
  substitution, bindings, and network policy. No FUSE, fanotify, credential
  broker, credential RPC, or custom network proxy.
- Follow the project's one-current-path policy: replace obsolete behavior in
  place, rather than maintaining passthrough/import and proxy modes in parallel.
- Do not change any host secrets, approvals, running sandboxes, or credentials
  during investigation without explicit approval. Do not commit unless asked.

## Historical findings: what this kit customized

These findings come from commit contents, not just commit subjects. Older
`spec.yaml` paths below are historical; the current descriptor is
`sbx-kit-pi.yaml`.

| Commit | Auth-related change | Consequence for this work |
| --- | --- | --- |
| `bbe5f44` | Initial OAuth binding already used `passthrough: true`, rendered `~/.pi/agent/auth.json`, and mapped token-response fields. README explicitly justified real-token exposure because Pi decodes the account ID from the JWT. | Passthrough is a deliberate compatibility workaround, not an accidental default. Fix its reason before removing it. |
| `51b890b` | Added tests requiring passthrough and the OAuth credential-file structure. Removed generated Pi user settings. | Replace obsolete passthrough assertions with observable isolation tests; preserve the rule against writing user settings. |
| `06bede0` | Made AGENTS preprocessing wait for a selected, authenticated model, retry on model selection/before-agent-start, and leave files unchanged on failure. | Preserve delayed-auth behavior; update guidance that currently tells users to run guest `/login openai-codex`. |
| `e6bfd36` | Moved Pi installation into the custom image; narrowed runtime network access to `auth.openai.com` and `chatgpt.com`. | Do not expand runtime egress to npm/model-catalog hosts to implement authentication. |
| `452e9fb` | Added `--import-codex-auth`, a host staging copy, private entrypoint argument, JSON converter, and creation-only import checks. Copied both access and refresh tokens so Pi could refresh independently. | This is the second real-credential path to remove, including its mounts, arguments, packaging, help, completions, and tests. |
| `794724e`, `ff0ed67` | Hardened/formatted the converter and moved runtime scripts to typed `.mts`; retained the same credential ownership. | Reuse validation and preservation principles, not the old refresh-token transfer. |
| `aff1acf` | Added native environment support and a private adapter that mounts the staging directory. | Remove staging from the native overlay too; changing only the entrypoint is insufficient. |
| `275e1c8` | Added narrow `UNDICI-EHPA` warning suppression while preserving proxy environment and existing Node options. | Keep this; it does not bypass authentication or disable Docker's proxy. |
| `2d6fcc4` | Introduced a locked production runtime, modular Pi CLI, package bin/export adjustments, and transport smoke tests. | These are packaging/security/transport tweaks, not a patch to Pi's JWT decoder or OAuth logic. Test the installed runtime, not only checkout dependencies. |
| `ba0511f`, `4689308` | Migrated to v3 and renamed descriptors. Moved provider/model/extension defaults to the image entrypoint; retained passthrough. | Use the current v3 descriptor and image entrypoint; do not recreate legacy schema branches. |
| `f66a4d5` | Made native YAML the single launch path; retained the staged import. | Preserve native planning/approval semantics while replacing import. |
| `e8fff4e` | Updated Pi to 1.7.0 and removed obsolete runtime dependency overrides. | Dependency cleanup is separate from authentication; it did not remove the JWT/account-ID constraint. |
| `da61845` | Replaced the child Pi classifier with an isolated request through the active session's model registry; removed the classifier-output extension. | The classifier now shares in-process provider/auth registration. Preserve request isolation, not a second CLI/extension-loading path. |
| `d05dad1` | Applied aligned `cross-spawn` 7.1.2 and `minimatch` 11.0.10 security overrides to development and runtime dependencies; extended actual-runtime smoke tests. | Preserve these current security fixes and their audits. They are not an OAuth/provider adapter. |

No kit-provided provider-auth/JWT-decoder source patch or `registerProvider`
auth adapter was found in the reviewed history. The main customizations are
OAuth passthrough, credential-file rendering, the importer, launch plumbing,
and the auth-aware classifier lifecycle.

### Current behavior that must not be mistaken for proxy isolation

- `sbx-kit-pi.yaml` enables passthrough and renders access **and refresh** tokens
  into guest `auth.json`.
- `scripts/run` stages the entire Codex auth file under
  `$XDG_STATE_HOME/sbx-kit-pi/import/native-<sandbox-name-hash>/` (default state
  home is `~/.local/state`), using directory mode 0700 and file mode 0600.
- `scripts/launcher-environment.mts` mounts that private staging directory
  writable so the entrypoint can delete the copy. The original is not mounted.
- `scripts/container-entrypoint` consumes `--sbx-pi-import-codex-auth` and runs
  `scripts/import-codex-auth.mts` before starting Pi.
- The converter derives millisecond expiry from JWT `exp`, prefers the source
  `tokens.account_id` over the JWT account claim, preserves other providers in
  Pi's auth file, and atomically publishes a mode-0600 replacement. It checks
  that expiry is positive, not that the token is currently unexpired. Parsing
  JWT claims is not cryptographic token verification.
- Cleanup runs in both host launcher and guest entrypoint. This reduces file
  lifetime; it does not keep credentials out of the guest.
- Import is creation-only because its additional mount is fixed at creation.
  A shared host secret update should not retain that artificial restriction.
- Pi refreshes imported credentials independently. The README warns against
  concurrent Codex/Pi use because refresh-token rotation can invalidate a login.

### Current integration point: the in-process AGENTS classifier

`extensions/agents-postprocessor.ts` makes an isolated model request inside the
current Pi session process through `ctx.modelRegistry.streamSimple(...).result()`,
using `ctx.model`. It reuses the active session's selected model and configured
provider authentication. There is no classifier child process or classifier-only
extension to load, and no separate credential import/registration path to add.

The auth integration must therefore work through the active model registry and
its provider runtime, including direct registry requests—not only hooks around
ordinary agent turns. `ctx.modelRegistry.hasConfiguredAuth(model)` must recognize
the supported sentinel-backed configuration without real guest credentials.
Local auth readiness is not proof that Docker has a secret or an approved
binding; missing host credentials/approvals must still fail safely.

Sharing the runtime does **not** make classification a conversation turn:

- The request contains only the classification prompt, numbered source, and
  `submit_agents_classification` schema. No conversation history, ordinary agent
  tools, context-file/skill loading, or executable tool loop is included.
- It uses `cacheRetention: "none"`, a fresh `sessionId`, and
  `disableContinuation: true` to separate provider continuation state. Do not
  attach it to the main conversation or persist it as a conversation turn.
- The submission is data, not a registered executable agent tool. Exactly one
  complete submission and exhaustive, valid line ranges are required before
  applying changes; on-demand content is extracted verbatim.
- Preserve source backups, source/prompt/processed hash caching, cache-only skill
  regeneration without auth, and deduplication of concurrent lifecycle hooks.
- On a cache miss, wait for a selected, authenticated model and retry through
  `session_start`, `model_select`, and `before_agent_start`. Turn cancellation,
  shutdown, provider/auth/validation failures, and concurrent source edits must
  not apply a late result or overwrite guidance.

Update the existing guest `/login openai-codex` notices to the chosen host-side
remediation. This classifier refactor removes a duplicate integration surface;
it does not solve Docker sentinel handling, JWT decoding, or token substitution.

## Request-path findings already established

Verified against Pi 1.7.0 source and isolated synthetic-token probes, with no
OpenAI requests or real credentials:

1. `pi-ai/dist/providers/openai-codex.js` declares OAuth authentication, not an
   ambient API-key method. A stored `type: api_key` credential alone does not
   configure the unmodified provider.
2. `pi-ai/dist/auth/resolve.js` refreshes OAuth credentials with five minutes or
   less remaining and persists the new credential under the credential lock.
3. `pi-ai/dist/auth/oauth/openai-codex.js` converts an OAuth credential to request
   auth as `{ apiKey: credential.access }`. The name `apiKey` is an internal
   bearer-token interface; it does not imply OpenAI API-key billing.
4. `pi-ai/dist/api/openai-codex-responses.js` decodes that token again to extract
   `https://api.openai.com/auth.chatgpt_account_id`. A separate credential
   `accountId` does not bypass the decoder.
5. The stream implementation sets `Authorization: Bearer <token>` and
   `chatgpt-account-id` **after** merging caller/model headers. An ordinary
   header override cannot fix the problem.
6. A plain `proxy-managed` token fails before any request, even with an explicit
   account header. A synthetic unsigned JWT with the expected claim passes
   local parsing; this is not proof that Docker can substitute it correctly.
7. Default transport attempts WebSocket at
   `wss://chatgpt.com/backend-api/codex/responses`; transport failures can fall
   back to HTTPS POST/SSE at the corresponding `https://` URL. Both paths build
   authentication headers. An HTTP-only wrapper is not a complete solution.
8. Pi's HTTP dispatcher installs npm Undici globals and `EnvHttpProxyAgent`.
   Preserve its proxy routing and compressed-response handling. Exercise actual
   installed CLI behavior as well as direct provider-unit probes.

Package paths above are under
`node_modules/@earendil-works/pi-ai/`; the running image uses
`/opt/sbx-kit-pi/runtime/node_modules/`. Recheck both before relying on behavior.
Temporary probes from the investigation are not required inputs to this plan;
reproduce them as maintainable tests when implementing.

## Docker facts and limits of current evidence

Docker documentation establishes that:

- Service secrets store values or dynamic sources through the OS-backed store;
  kits declare service routing/header format, and bindings approve their use.
- Global secrets are shared. Sandbox-scoped entries override global entries.
  Service-secret value updates apply to existing local sandboxes without a
  restart; changing kit credential routing requires recreation.
- Proxy-managed substitution happens on outbound HTTPS after the request leaves
  the guest. Ordinary HTTP does not perform secret substitution.
- Managed OAuth interception and service-token injection are distinct flows.
  Dynamic-command sources return a scalar secret, not a Pi OAuth JSON record,
  and cannot be combined with `--oauth`.
- `set-custom` is also native Docker functionality, but Docker recommends
  service-based secrets when possible. Custom placeholders are not the chosen
  default merely because Pi validates token shape.

The host `sbx` executable was not available inside the research sandbox.
Documentation and mocked Pi transports do **not** prove the installed daemon's
service matching, sentinel handling, WebSocket substitution, or keychain
backend. The separate owner-reported native baseline below now supplies that
transport evidence, but end-to-end Pi compatibility is still unverified. V2
examples are not authority for the current v3 capability schema.

## Host preflight evidence: sbx 0.55.0

The host owner supplied output from `sbx --version`, `sbx secret --help`,
`sbx secret set --help`, and `sbx secret ls --help`:

- Installed CLI: `v0.55.0`, commit
  `4e3a1998da25c1634f14e4c6ddc6ccefc9904449`, build `46441190749.1`.
- Service values can be read from stdin. Service secrets default to global
  scope; `--sandbox` selects a sandbox-scoped entry.
- `secret ls` supports service/scope filtering and `--quiet` for names only.
  Use names-only output for investigation; do not copy secret-bearing or
  partially masked listing output into the agent session.
- `--force` bypasses overwrite confirmation. Its availability is not approval
  to overwrite an existing credential or bypass native credential bindings.
- The CLI help lists built-in services, without `openai-codex`. Current Docker
  credential documentation explicitly supports kit-declared service identifiers
  through the same `sbx secret set` flow, without separate registration. The
  built-in list alone is therefore not evidence that `openai-codex` is invalid.
  Keep the dedicated service as the proposed design; verify it with a synthetic
  secret rather than repurposing the shared built-in `openai` credential.

Current Docker credential documentation provides this v3 service-routing shape:
`config.apiKey.name`, `proxyManaged: true`, and `inject` entries containing
`domain`, `header`, and `format` (for example `Authorization` and `Bearer %s`).
The `apiKey` capability describes bearer-header injection; it does not require
OpenAI API-key credentials or a change to subscription billing. This is
kit-schema evidence, not proof that Pi accepts the resulting sentinel.

The owner subsequently ran `scripts/credential-check` on the host. D-Bus
reported `b true` for ownership of `org.freedesktop.secrets`, confirming a running
Secret Service. Both the global-only and all-scopes names-only queries returned
no `openai-codex` entries. These read-only results do not prove which backend
Docker actually selects; recheck secret scope and ownership before enrollment.

The owner confirmed the synthetic probe's keyring record through the metadata
helper and subsequently supplied a complete successful native probe run.
Kit-declared service support, HTTPS/SSE and WebSocket header substitution,
non-secret placeholder shapes, owned global overwrite/live updates on fresh
connections, and missing-secret authentication failure are now host-observed.
Denied bindings/network, established WebSocket reuse, scoped-override transport precedence, and
real Pi integration remain untested. The agent sandbox has no `sbx` executable;
these are owner-reported host results, not mocked-test conclusions.

Sources: [Docker credential configuration](https://docs.docker.com/ai/sandboxes/configuration/credentials/)
and [secret set reference](https://docs.docker.com/reference/cli/sbx/secret/set/).
The linked upstream `credential@1` specification could not be retrieved during
this follow-up; its complete schema has not been independently checked.

### Approved local-endpoint probe: baseline verified

The owner explicitly approved creation/removal of the temporary sandbox and
synthetic service secret `sbx-pi-credential-probe`, and requested a local test
endpoint. `scripts/credential-probe --run` prepares that endpoint and exercises
standard-service HTTPS/SSE, WebSocket upgrade/data, optional non-secret bearer
shapes, rotation on fresh connections in the same sandbox, and missing-secret
behavior. See [probe instructions and limits](credential-probe.md). It never
reads production credentials, installs a host CA, disables TLS verification, or
rewrites native approval configuration. Host keyring confirmation and native
credential approval remain interactive. Existing names cause refusal.

The owner supplied all ten PASS lines and `Baseline probe complete` after
mkcert host preparation. This is positive native-host evidence:

| Scenario | HTTPS/SSE | WebSocket | Host-observed authentication |
| --- | --- | --- | --- |
| Initial declared sentinel | 200 | 101 | `initial` |
| Non-secret opaque bearer | 200 | 101 | `initial` |
| Non-secret JWT-shaped bearer | 200 | 101 | `initial` |
| Owned global secret rotated; fresh connections in the same sandbox | 200 | 101 | `rotated` |
| Global secret removed | 401 | 401 | `other` (the non-secret guest placeholder) |

Every authenticated case reported `tls-peer=different-certificate`,
`tls-names=localhost`, and `proxy-ca=provided`, in addition to the expected
host-observed bearer. Thus this proves replacement, not merely a successful
TLS connection. The guest bearer-hash isolation check did not report exposure
of either stored synthetic value. The mkcert-issued endpoint is accepted by
Docker's upstream verifier on this tested path.

On secret removal, both transports reported `tls-peer=endpoint-direct` and the
endpoint received the non-secret placeholder before rejecting it with `401`.
This verifies **authentication failure**, not a proxy-side pre-egress block.
Do not describe missing-secret behavior as suppression of all requests. No
stored synthetic bearer or real credential was sent in that case.

Global rotation was observed without sandbox recreation or runtime relaunch.
Each probe request/upgrade used a new connection. Rotation/removal effects on
an already established WebSocket, denied bindings/network, scoped-override transport precedence,
sharing across two sandboxes, and real Pi/Codex authentication remain untested.
Opaque/JWT-shaped bearer success permits testing a non-secret JWT-shaped Pi
placeholder, but does not prove that Pi accepts or resolves it correctly.

The owner uses `secret-tool`; `scripts/credential-keyring-check` identifies the
synthetic record through Secret Service metadata only. It never retrieves
secret values or prints unrelated metadata. Negative/opaque metadata remains
inconclusive. `--diagnose` reports only operation names/counts/fixed failures.
This is owner-confirmed storage metadata, not an independent storage trace.

The current fixture uses canonical `https://localhost:<port>` consistently for
URL, CONNECT authority, TLS SNI and HTTP Host through Docker's explicit proxy.
The kit declares both `host.docker.internal` and `localhost`; native API-key
domain approval and exact host/port network permission are separate gates.
`scripts/credential-probe --binding-check` reads only this service's saved
approval metadata. No approval file, DNS, firewall, global/wildcard network
allow, listener exposure, or hostname verifier is rewritten by the probe.
Only current-port policy rows describe a current attempt.

The probe requires an existing host-trusted mkcert CA outside the checkout.
It reads its public certificate and signing-key metadata, then asks mkcert to
issue the temporary leaf and verifies its signature. Only the public leaf
enters the guest; connection-local partial-chain trust avoids importing the
issuer CA. TLS validity/hostname checks stay enabled. CA creation/installation
and shared-daemon restart remain separate, confirmed manual `Makefile.mkcert`
actions, never probe dependencies. Private keys and signing passphrases must
not enter the agent session. Temporary leaf files are cleaned up; persistent
CA files are untouched.

The script completed with no reported cleanup error. Removal has not been
independently re-listed. Native approval entries and Docker build cache remain
by design; do not remove unrelated state or recreate other sandboxes.

Local validation completed in the agent sandbox:

- Endpoint/client tests use an ordinary CONNECT tunnel with **no substitution**;
  they cover both transports using a CA-issued leaf trusted without its issuer,
  expired-leaf/unrelated-certificate and hostname rejection, no direct-route
  fallback, redacted output, authentication
  failure, rotation of the endpoint's expected token, and refusal to count an
  unchanged endpoint certificate as successful substitution. A trusted
  localhost-only peer rejects the alias URL but accepts the canonical URL with
  hostname verification still enabled; no credential substitution is simulated.
  Hostname-error tests retain public peer hashes/known-name matches without
  exposing arbitrary certificate names. Bounded 502-body tests classify TLS,
  connection, DNS, timeout, and unknown failures without disclosing raw bodies
  or synthetic tokens; endpoint telemetry retains counters/categories only.
- Read-only CA-preflight tests reject missing, non-CA and workspace-local
  material without generating or changing CA files. The PKI fixtures are local
  OpenSSL-generated test files, not the host owner's mkcert CA or system trust.
- A pseudo-terminal test with mocked `sbx`/`busctl`/`mkcert` validates native-run-before-
  exec ordering, sandbox-scoped policy logging before cleanup, synthetic-value
  redaction, and cleanup even when log collection fails. It also checks refusal
  to send requests when the canonical alias lacks native API-key approval.
  It also checks mkcert issuance without install/uninstall calls, preservation
  of existing CA key bytes, and upstream-trust failure reporting/cleanup without
  trust changes.
  It is not a Docker authentication test.
- `Makefile.mkcert` tests use fixture administrative tools only. They check safe
  default help, normal-user execution, confirmation/EOF cancellation, system-only
  trust changes, preservation of existing CA files/configuration, independent
  restart, and failure propagation without retries. They do not install packages,
  edit actual trust stores, restart a daemon, or prove host TLS trust selection.
- `npm test` passed (166 passed, 4 environment-dependent tests skipped), along
  with type-checking, lint, formatting, and Bash syntax checks.
- The generated v3 workload built successfully with `docker build --file`,
  using `docker/sandbox-kit:3` frontend `3.0.0-m.14`. Its built image was checked
  for the `sleep` entrypoint, Node 22.23.4/native TypeScript support, and absence
  of TLS key/certificate files in staged kit sources. After changing the default
  command to `["0"]`, the workload was rebuilt and its default command smoke-
  tested with `docker run --network none`; it exited successfully. These checks
  do not exercise host `sbx run` credential setup. The key stays outside the kit
  build context.

The validation bullets above are offline/local results, not Docker proof. The
separate owner-reported native run establishes the synthetic baseline described
above, but **not successful Pi integration**. The offline Pi request-construction
proof below now establishes a supported compatibility candidate. Do not register
real credentials with the test endpoint or claim the remaining negative,
multi-sandbox, scope-override transport precedence, connection-reuse, or
real-provider checks passed.

### Offline Pi compatibility proof: request construction verified

`tests/helpers/codex-placeholder-provider.mts` contains a **test-only candidate**,
not a production extension. It selects the native `openai-codex` provider through
`builtinProviders()` from `@earendil-works/pi-ai/providers/all`, replacing only its
supported `Provider.auth.apiKey.check/resolve` interface. The complete provider is
registered with `ModelRegistry.registerProvider(provider)` or
`pi.registerProvider(provider)`. It retains `openai-codex`, the bundled catalog,
the Codex subscription endpoint,
and the unmodified built-in `stream`/`streamSimple` implementations. No dependency
patch, stream copy, settings file, real credential, login or refresh flow is added.

The resolver constructs an explicitly unsigned, non-secret JWT-shaped placeholder
from separately supplied dummy account ID and finite expiration metadata. Its
payload has the account claim Pi decodes locally, `exp`, and `sbx_pi_placeholder`.
It is not a valid OAuth credential. The fixture uses one-minute metadata and a
controllable clock, not a fake OAuth record, refresh token or infinite expiry.
Missing, invalid or expired metadata resolves no authentication. Expiration is
checked at request time even when `hasConfiguredAuth()` still has a cached positive
snapshot; readiness is not proof of a host secret, approved binding or live token.

`tests/codex-placeholder.test.mts` and the real-registry cases in
`tests/agents-postprocessor.test.mts` establish:

- Auth readiness and model availability without stored credentials; provider
  identity/catalog preservation and no credential-store writes.
- Both registry stream entry points reach the actual built-in SSE and WebSocket
  implementations with the intended bearer and `chatgpt-account-id`. Caller
  account/authorization headers cannot replace those values. WebSocket success
  cannot be satisfied by an SSE fallback. Text events, final output and usage
  are parsed by the built-in response implementation.
- Opaque-bearer failure before dispatch, even with an explicit account header;
  missing/expired metadata, stored API-key and request-key override rejection;
  cancellation before dispatch and authentication failure without credential
  fallback. Unrelated stored entries are preserved.
- Fresh-request metadata re-resolution and the built-in WebSocket-to-SSE fallback
  retaining authentication headers. This does **not** implement safe global
  account switching or verify authentication reuse on established connections.
- The unchanged AGENTS classifier uses the real selected model/registry, processes
  a built-in tool-call response over WebSocket or SSE fallback, and preserves its
  isolated context, non-executable schema, no-cache/continuation options, source
  backup and verbatim extraction. Missing auth defers a cache miss and permits
  retry; authentication failure preserves guidance; a cache hit regenerates
  skills without metadata or another request.
- One inline provider registration serves an SDK conversation and real SDK manual
  compaction in each `tui`, `print` and `json` **extension context mode**. These are
  not actual terminal, print/JSON CLI subprocess or automatic model-selection tests.
  The SDK cases explicitly await the registry's asynchronous availability refresh.

Transport boundaries are mocked: global fetch and the WebSocket constructor never
connect, while real built-in request conversion and response parsing run. The
fixture uses an isolated home, empty in-memory credentials/models storage and
`PI_OFFLINE`; it never opens Codex/Pi auth files, enrolls a Docker secret, changes
trust/policy or contacts OpenAI. These tests are Pi construction evidence, not
Docker substitution or real upstream authentication evidence.

Local validation: **189 passed, 4 environment-dependent tests skipped**, with
strict type-checking, lint, formatting and whitespace checks passing. The focused
57-test suite also passed using `/opt/sbx-kit-pi/runtime/node_modules/` Pi AI and
coding-agent **1.7.0** packages: unchanged proof sources and the checkout classifier
were copied into an isolated temporary test tree whose `node_modules` points at
that installed runtime. No image, installed dependency or running session changed.
Reproduce the focused checkout proof with:

```bash
node --test tests/codex-placeholder.test.mts tests/agents-postprocessor.test.mts
```

Important integration limits:

- Pi names this native external-bearer interface `apiKey`, and reports its auth
  type as `api_key`; `isUsingOAuth()`/`isUsingSubscription()` are false. This is a
  local status/UI limitation, **not** a switch to OpenAI API-key billing: provider
  and destination remain `openai-codex` and `chatgpt.com/backend-api/codex/responses`.
- Existing stored OAuth records shadow ambient resolution. The candidate removes
  guest OAuth handlers, so those records do not cause refresh or silently become
  a fallback. Deployment must handle their presence explicitly, without deleting
  user data or assuming that a settings-free provider override erases old secrets.
- The SDK cases alone do not prove actual CLI startup or model-selection/readiness
  ordering. The separate CLI evidence below covers those paths, but not a bundled
  production extension, image smoke test, host account/expiry handoff, or combined
  Pi + native Docker + real Codex requests. Production passthrough/import and all
  existing credentials remain unchanged.

### Offline Pi CLI proof: startup and readiness verified

`tests/codex-placeholder-cli.test.mts` starts the actual modular `dist/cli.js`
in isolated subprocesses with dummy metadata and mocked fetch/WebSocket boundaries.
It uses a temporary home, workspace and agent directory, explicit test extensions,
no executable tools or MCP, offline mode, and in-memory sessions. Fixture-only
settings and an unrelated non-secret credential entry remain unchanged. The clean
child environment carries no ambient credentials, proxy settings or Node preloads.
No real Codex/Pi auth file is opened, credential enrolled, or running session changed.

The CLI proof establishes:

- Print and JSON execution each succeed with explicit provider/model selection,
  a model scope, and automatic authenticated-model selection. Automatic-selection
  cases also load the classifier before the auth extension. Each process registers
  the candidate once; startup and pre-turn contexts have the intended model and
  configured auth without a test-driven refresh, readiness retry or startup delay.
- Pi's CLI itself flushes factory provider registrations and awaits a local
  availability refresh before model selection. An awaited asynchronous extension
  factory therefore suffices; no `session_start` registration or auth bypass is
  needed. This is native CLI ordering, not the SDK proof's explicit refresh.
- The unchanged AGENTS classifier completes its isolated direct-registry request
  during startup before the conversation request. Both use the selected model and
  unsigned placeholder/account headers. The original source and verbatim skill
  extraction survive, and JSON output contains only one assistant conversation
  turn, not the classifier submission.
- Successful built-in SSE and WebSocket requests are distinguished in the trace;
  an SSE fallback cannot satisfy a WebSocket assertion. The classifier's default
  auto transport also exercises its existing fallback when the fixture rejects
  WebSocket connection establishment.
- An actual TUI process under a Python pseudo-terminal starts ready, classifies,
  answers an initial prompt, handles typed `/compact` with built-in summarization,
  and exits through typed `/quit`. Classification, conversation and compaction
  all use the same registration/model with valid placeholder headers.
- Missing/expired metadata leaves no automatically selectable model and dispatches
  no request or upgrade; guidance remains untouched. A mocked upstream `401`
  makes print mode fail without storing Codex credentials or changing the unrelated
  fixture entry. This is not a real Codex authentication test.

The CLI loader exposed a packaging issue invisible to direct SDK imports: its
root `pi-ai` alias misroutes the individual `providers/openai-codex` subpath.
The candidate now uses the documented `providers/all` entry and its exported
`builtinProviders()` factory to select the unchanged native Codex implementation.
The candidate is separated from `tests/helpers/codex-placeholder.mts`, which owns
transport fixtures and parser data. There is no dependency patch, copied catalog,
stream replacement, loader workaround or parallel production auth path.

The test preload installs transport mocks before CLI execution and rejects real
socket connections as a backstop. Traces contain fixed lifecycle/request categories,
transport and model identity, not authorization headers, bearers or provider payloads.
This verifies construction and lifecycle behavior, **not** actual proxy routing,
TLS, Docker substitution, established WebSocket rotation, or upstream acceptance.

All ten CLI cases passed against both checkout and installed Pi **1.7.0** packages,
including the real TUI case. The combined compatibility, classifier and CLI suite
also passed **67 tests, none skipped**, using the installed packages in an isolated
test tree. Full local validation: **199 passed, 4 environment-dependent tests skipped**,
plus type-checking, lint, formatting and whitespace checks.
Reproduce the CLI proof with:

```bash
node --test tests/codex-placeholder-cli.test.mts
SBX_PI_CLI_TEST_RUNTIME=/opt/sbx-kit-pi/runtime \
  node --test tests/codex-placeholder-cli.test.mts
```

The installed-package run copies unchanged test sources into a temporary directory
whose dependency resolution points at the installed runtime. It does not install an
extension in `/opt/sbx-kit-pi/`, launch the production entrypoint, or build/recreate
an image or sandbox. Production token synchronization, metadata handoff, explicit
handling of existing guest OAuth records, bundled-extension/image integration, and
combined Pi + Docker + real Codex requests remain separate gates.

### Host synchronization checkpoint: fixture-verified, not connected to launch

`scripts/codex-credential-sync.mts` implements the explicit host-only
`sbx-pi credential-sync [--enroll]` action (also `./scripts/credential-sync`).
It reads/validates Codex's access-token snapshot under a shared private lock,
uses only stdin for the global service update, and publishes strict account/expiry
metadata under the host state directory. It requires no refresh token, never
changes the Codex file, and does not invoke login/refresh or start a sandbox.
See [the command contract and limitations](credential-sync.md).

Initial enrollment is explicit and refuses existing unowned secrets. Updates are
limited to the enrolled account; account switches, inconsistent private state,
visible scoped overrides and uncertain prior writes are refused. Native commands
have bounded output/waits and a sanitized environment. Secret Service metadata
is checked before/after storage without retrieving values; a running service
alone is not counted as backend evidence. Disk-fallback reports and verification
failures leave no published metadata. Since such a report can follow a native
write, refusal is not rollback: a durable pending marker prevents automatic retry.
The script never removes a native secret, approval, override, or stale lock.

`scripts/codex-credential-metadata.mts` defines exactly schema version, account ID
and finite expiration. The JSON handoff remains **host-only** in this checkpoint;
no metadata is yet passed to a guest. Fixture tests cover source preservation,
stdin/argv/env isolation, source/ownership/account failures, minimal publication,
parallel ordering, lock safety, command limits, interruption, fallback and pending
review. They use generated synthetic tokens and fixture executables only.
Full checkpoint validation: **239 tests passed, 4 environment-dependent tests
skipped**, plus type-checking, lint, formatting, Bash syntax, whitespace and
changed-source secret-pattern checks. The skips remain the three Zsh cases and
the native GTK review test, not credential-synchronization tests.

### Native scoped-listing behavior: characterized, strict probe remains failed

The owner ran `./scripts/credential-probe --run --check-scopes` on the confirmed
`sbx v0.55.0` host, using only the separately approved synthetic
`sbx-pi-credential-probe` sandbox/service. Its names-only results were:

| Stage | Global | Sandbox | All scopes |
| --- | --- | --- | --- |
| Global only | 1 | 0 | 1, exit 0 |
| Scoped `set` returned exit 0 | 1 | 1 | Unavailable, exit 1 |
| Owned scoped entry removed | 1 | 0 | 1, exit 0 |

This establishes explicit visibility of both scopes and an all-scopes read
failure while both entries exist, followed by recovery after scoped removal.
It is **not silent deduplication**, a failed scoped write, or successful
all-scopes duplicate preservation. The native error remains unclassified; do
not guess its cause from this output. The strict probe correctly fails overall,
sends no transport requests, and does not retry failed mutations. No further
mutating rerun is needed just to repeat this case. Final sandbox/global absence
has not been re-listed for that run; earlier read-only status snapshots were clear.
`./scripts/credential-probe --scope-status` inspects only this probe's presence
and names-only counts without cleanup, CA reads, direct D-Bus calls or Codex/Pi
auth-file reads.

The existing synchronizer refuses failed all-scopes queries before native
mutation. Its fixtures verify unchanged source/ready owner/metadata and no write
for both enrollment and owned-update failures. Probe fixtures cover the observed
failure/recovery sequence, post-removal read failure, hidden names, partial-output
suppression, cleanup ordering and no automatic retries. Native error refusal is
fail-closed, not a reason to drop the query, treat failure as an empty list, force
an update, adopt an override or declare the strict probe passed. This characterizes
one override on the tested CLI, not all scoped configurations or native execution
of Codex synchronization. Production enrollment/cutover remain unverified and
separately approved operations.
See [the native observations and procedure](credential-probe.md#native-scope-listing-experiment).
The linked upstream raw `credential@1` specification returned 404; the complete
specification and remaining installed binding/environment help remain unverified.
The current public capability page still links that repository; the follow-up
GitHub API request returned 401, not a retrieved specification. Public `env create`
reference review confirms that `--force` approves an environment plan and
`--no-input` fails when input is needed; neither is credential-domain approval.
No production secret was enrolled or synchronized. The reported host run used
synthetic probe resources only; their final absence has not been independently
confirmed. Optional-scope/diagnostic checkpoint validation: **243 tests passed,
4 environment-dependent tests skipped**, with type-checking, lint, formatting,
Bash syntax and whitespace checks passing. These automated results are separate
from the owner-reported native scope observations and do not prove production
image or real Codex integration.

Ordinary launches, the descriptor, guest importer, entrypoint, Pi extensions and
image remain unchanged. Synchronization is not an alternate guest auth mode.
Wire it into launch only with the single-path replacement of obsolete import and
passthrough, supported production provider registration, explicit old-credential
handling, and image validation. Do not silently erase existing guest records.

## Implementation plan

### 1. Establish the exact host contract before choosing an adapter

- [x] Record host CLI version/secret help and verify arbitrary kit-declared
      service support, stdin handling, global scope, owned overwrite behavior,
      and live value updates in the native synthetic probe.
- [ ] Read the complete current v3 `credential@1` specification and remaining
      binding/environment help. The fields used here are supported by current
      Docker documentation and the successful native run; the full linked
      specification has not yet been independently retrieved.
- [x] Verify a running Linux Secret Service and the backend actually selected by
      Docker (owner-confirmed synthetic record metadata). If only file fallback
      is available, report it and obtain approval before using it. Never
      manipulate Docker's keychain items/files directly.
- [x] Establish whether a global `openai-codex` entry already exists and whether
      relevant sandbox-scoped overrides exist, without dumping secret values.
      Do not overwrite an existing credential with different ownership silently.
- [x] Characterize same-name global/scoped listing behavior on the installed host
      CLI: explicit scopes show 1/1; all-scopes fails, then recovers after scoped
      removal. Preserve fail-closed refusal. The strict duplicate-preservation
      probe did not pass; this is not production synchronization validation.
- [x] With approval, use a synthetic secret and a host-controlled HTTPS test
      endpoint to observe upstream authentication without exposing real tokens.
      Reuse an approved disposable sandbox where possible; any additional
      sandbox must be explicitly named, temporary, and removed after testing.
      Do not change unrelated sandboxes or register real tokens with an echo site.
- [x] Verify service selection, placeholder requirements, header rewriting,
      missing-secret authentication failure, and substitution during a WebSocket
      upgrade as well as HTTPS/SSE. Both opaque and JWT-shaped non-secret
      bearers work; removal forwards the placeholder and the endpoint returns 401.
- [ ] Verify denied credential bindings and denied network access independently.
- [x] Verify an owned global secret update reaches fresh SSE/WebSocket connections
      in the same sandbox without recreation or native runtime relaunch.
- [ ] Verify established WebSocket behavior across rotation/removal separately;
      authentication is normally negotiated at connection establishment, not on
      every message. Do not infer this behavior from fresh-connection results.

**Gate:** do not implement a guessed sentinel shape or capability field. If the
host is unavailable, stop with the exact remaining host checks rather than
building another broker or claiming success from mocked tests.

### 2. Choose the smallest Pi compatibility change

Before implementing an extension, read the installed Pi provider/extension
API docs and relevant examples in full. Preserve the built-in Codex model
catalog, request conversion, tools, usage, cancellation, retries, and streaming.

- [x] Identify a narrow supported native-provider auth override using separately
      supplied account metadata and a non-secret placeholder. Keep provider
      identity `openai-codex`; the offline CLI model-selection proof also passes.
      Production integration remains pending.
- [x] Account extraction is inside the built-in stream function: show exactly
      how the candidate gets past it for **both** transports. The unsigned
      placeholder carries the expected account claim; Docker substitution was
      established separately, not by these offline request-construction tests.
- [x] Compare against a JWT-shaped **non-secret** placeholder after step 1
      proves the standard service flow can support it. No fake refresh
      credentials or effectively infinite expiry are used.
- [x] Avoid copying the whole Codex stream implementation, maintaining an
      upstream fork, or mutating installed dependencies with string replacement.
      If no narrow supported solution exists, document the required upstream
      change and obtain approval before expanding scope.
- [ ] If WebSocket substitution is unsupported, report the limitation. An
      explicitly selected SSE-only design needs approval and documentation;
      automatic fallback alone is not proof of correct authenticated WebSockets.
- [ ] Register the integration once in the main Pi process and ensure it is
      available to the active model registry before classification runs. Verify
      both `hasConfiguredAuth(model)` readiness and direct `streamSimple`
      requests; an agent-turn-only hook is insufficient. Do not add a classifier
      subprocess, separate auth registration, or classifier-output extension.
      Cover interactive and print/JSON execution, plus compaction/summarization.
      The test-only CLI candidate now passes these startup/readiness paths;
      production registration and bundled image integration remain pending.

**Gate:** add offline tests demonstrating placeholder-based request construction
before touching production credentials. Clearly identify any remaining upstream
or host blockers instead of introducing a passthrough fallback.

### 3. Implement host-to-Docker access-token synchronization

- [ ] Read the Codex file only on actual launch or an explicit synchronization
      action. `--help`, completions, `config-show`, and `plan-show` must not read
      credentials, synchronize secrets, refresh tokens, or prompt for login.
      The explicit action and side-effect-free diagnostics are fixture-tested;
      automatic actual-launch integration remains pending.
- [x] Validate JSON structure, nonempty access token, usable expiration, and a
      consistent account ID. Reject malformed, missing, expired, or conflicting
      metadata without modifying the source or replacing a working stored secret.
      Do not require/copy a refresh token for an access-token-only operation.
- [x] Send only the access-token string to the same global Docker service using
      stdin. No token in argv, shell interpolation, environment variables, logs,
      generated YAML, TOML, temporary files, or host-RPC queues.
- [x] Use argument-array subprocess calls, bounded waits, and secret-safe error
      reporting. Do not echo resolver output or upstream response bodies. Require
      explicit initial enrollment/ownership approval; do not add `--force` to
      bypass Docker approval or overwrite unrelated global state.
- [x] Serialize shared read/validate/update operations outside sandbox-writable
      mounts so concurrent launches cannot publish stale snapshots out of order.
      Publish/read the minimal account metadata consistently with token updates.
- [x] Define account-switch handling explicitly. One global secret means one
      shared upstream account. Do not silently rotate all active sandboxes to a
      different account while their account headers still refer to the old one.
- [x] Document that Docker stores a snapshot: Codex refreshing its own file does
      not update a literal Docker secret. Re-synchronize after Codex refresh;
      long-running sessions must fail clearly on expiry, not refresh in the guest.
      Do not add a background refresh owner, command-source mode, or duplicate
      token store without a separate requirement.
- [ ] If a public resource/action command is needed, use the project's flat
      noun-verb convention (for example `credential-sync`) and align help,
      completions, and tests. Keep ordinary launches idempotent after enrollment.
      `credential-sync` is implemented with matching help/completion/tests;
      ordinary launch integration remains pending.

The checked items in this section are implementation/fixture evidence, not native
Codex synchronization validation. The separate native scope experiment above
characterizes failure/recovery for one override on the tested CLI; never ignore
a failed scope query. Host-private path placement outside all writable mounts,
production backend/enrollment checks and launch integration remain unverified.

### 4. Replace obsolete guest-credential paths in place

- [ ] Update `sbx-kit-pi.yaml` to the verified service injection declaration and
      minimal runtime hosts. Remove the passthrough/real-token file-rendering
      workaround rather than merely adding another credential mechanism.
- [ ] Remove or replace `--import-codex-auth` semantics as one canonical workflow;
      do not keep a compatibility alias for the old raw-credential transfer.
      Remove `--sbx-pi-import-codex-auth`, import staging/cleanup, and import mounts
      from launcher, config plumbing, types, and environment adapter.
- [ ] Replace/remove `scripts/import-codex-auth.mts` and its Dockerfile/Makefile
      packaging references. Keep provider/model/extension defaults centralized
      in `scripts/container-entrypoint`; preserve caller Pi arguments.
- [ ] Keep `extensions/agents-postprocessor.ts` on the active session's selected
      model and registry, with its isolated context and continuation state.
      Preserve authenticated-model checks/retries, deduplication, validated hash
      caching, source backups, verbatim skill extraction, cancellation, and
      concurrent-edit protection. Change guest-login instructions to the actual
      host-side remediation; do not bypass readiness checks to force a request.
- [ ] Do not repurpose this work to alter host RPC, Git signing, session mounts,
      unrelated providers, or user Pi settings. Do not disable proxy routing.
- [ ] Do not silently delete existing guest `auth.json` or global OAuth records.
      Explain that old guest secrets remain until explicitly removed/recreated;
      preserve unrelated providers/data and obtain approval for cleanup.

### 5. Replace tests and update current documentation

Test observable behavior and security invariants, not incidental source text.
In particular, old tests requiring `passthrough: true` must be replaced, not
preserved as compatibility requirements.

Required automated coverage:

- Host source unchanged; no refresh-token dependency/transfer; malformed,
  unreadable, expired, and account-mismatched source failures leave the existing
  Docker secret untouched. Secret updates use stdin, never argv/env/files.
- Exactly one global service across different project names and native sandbox
  names; no generated per-sandbox credentials or implicit deletion of overrides.
- Safe concurrent synchronization, account changes, missing keychain, denied
  approval, subprocess failures/timeouts, and redacted diagnostics.
- Pi placeholder auth status and request construction; interactive, print/JSON,
  direct classifier-registry, and compaction paths. Prove the classifier uses
  the same in-process provider/auth registration and selected model without
  requiring a second CLI process or a separate guest credential path.
- Extend `tests/agents-postprocessor.test.mts` with sentinel-backed registry
  integration coverage, not only mocked auth readiness. Preserve its isolated
  context, non-executable submission schema, separate continuation state,
  exhaustive validation, source backup, hash cache, and verbatim extraction.
  Missing auth defers a cache miss; a cache hit can regenerate skills without
  auth or a model call. Failures, cancellation/shutdown, and concurrent edits
  leave current guidance intact; concurrent hooks share one request.
- HTTP/SSE and WebSocket handshake auth construction; no guest OAuth-refresh
  request, no hidden raw-token fallback, no caller-argument loss.
- Read-only diagnostics/planning/completions have no credential side effects.
  Unrelated user configuration and provider credentials are preserved.
- Image smoke tests exercise the actual installed Pi and auth integration, not
  only helper functions. Existing patched-dependency, process-spawning, MCP
  stdio, model-glob, compression, extension, and skill coverage remains intact.

Update README startup/security/sign-out/recreation instructions,
`docs/runtime.md`, relevant `docs/configuration.md` and `docs/development.md`
sections, help/completions, and project notes as necessary. Explain:

- How the single global secret is enrolled, synchronized, and explicitly removed.
- Global deletion/rotation affects every sandbox using that service; guest
  `/logout` is not revocation of the shared host credential. Removing a binding
  and removing a stored secret are distinct operations.
- Linux keychain prerequisites and Docker's disk fallback, without promising
  application-level keychain access controls that have not been verified.
- Snapshot expiry, account consistency, scoped overrides, and connection reuse.
- Real tokens stay out of the guest, but authorized API use is still possible
  from a compromised sandbox. Do not claim process-level authorization.

### 6. Validate and deploy deliberately

Run `npm test`, `npm run typecheck`, `npm run lint`, `npm run format:check`, and
`./scripts/check` as applicable. Validate the v3 descriptor with
`docker build --file sbx-kit-pi.yaml .`; do not use the legacy `spec.yaml` name
or assume `sbx kit validate --offline` can build v3 sources.

Before release, run host integration tests with user approval:

1. Fresh sandbox obtains sentinel/metadata only and completes real Codex text
   and tool requests through Docker substitution.
2. Classifier startup/cache miss uses the session's selected model and registry
   with sentinel-backed authentication, without adding a conversation turn or
   sharing its continuation state. Cache hits need no request; compaction works
   through the same provider/auth integration.
3. The global secret update reaches an existing sandbox without recreation;
   network/binding denials remain effective and leak no real credentials.
4. Verify sharing across two approved existing/disposable sandboxes without
   creating persistent per-sandbox secret entries. If a second test sandbox is
   needed, ask first and clean it up; do not recreate unrelated environments.
5. Verify missing/expired/removed host secret, refresh followed by synchronization,
   account-switch handling, SSE and WebSocket behavior, and no secret-bearing
   guest files or captured transcripts. Inspect sensitively without printing
   credentials into the agent session or committing captures.

For image changes, use the kit's semver in `package.json`, its lockfile, and the
workload image tag. If Pi itself changes, update Dockerfile version and both
package manifests/lockfiles. Publish the tested image before normal recreation.
The running `/opt/sbx-kit-pi/` installation does not update when checkout files
change. Warn that recreation deletes sandbox-local data and get approval after
backups; never perform it merely to complete this plan.

## Definition of done

- One global Docker-managed service secret, using the verified Linux keychain
  backend, serves all intended Pi sandboxes through standard approved routing.
- Codex alone owns the original login and refresh. Real access/refresh tokens
  are absent from guest auth files, metadata, args/env, sessions, and RPC queues.
- Pi's main and auxiliary requests work with the selected sentinel/account
  integration, including the classifier's direct call through the active model
  registry without a separate credential path or conversation turn. Transport
  limitations are explicitly verified and documented.
- Secret-value updates do not require recreation; necessary kit/image deployment
  does, with user-approved data preservation.
- The obsolete passthrough/import code, tests, and current-workflow documentation
  are removed or replaced. No parallel legacy mode or speculative migration.
- Final report distinguishes offline/source evidence from real host tests,
  names all skipped checks, and lists remaining blockers without claiming success.

## References for the implementing agent

- [Docker secret CLI](https://docs.docker.com/reference/cli/sbx/secret/)
- [Service-secret creation](https://docs.docker.com/reference/cli/sbx/secret/set/)
- [Credential routing, storage, scopes, and bindings](https://docs.docker.com/ai/sandboxes/configuration/credentials/)
- [Docker request architecture](https://docs.docker.com/ai/sandboxes/architecture/)
- [Current v3 capability documentation](https://docs.docker.com/ai/sandboxes/customize/author/capabilities/)
- [Native environments and approval semantics](https://docs.docker.com/ai/sandboxes/configuration/environment-files/)
- Local: `README.md`, `docs/runtime.md`, `docs/configuration.md`,
  `docs/development.md`, `sbx-kit-pi.yaml`, `scripts/run`,
  `scripts/container-entrypoint`, `scripts/import-codex-auth.mts`,
  `scripts/launcher-environment.mts`, `extensions/agents-postprocessor.ts`,
  `tests/spec.test.mts`, `tests/launcher-config.test.mts`,
  `tests/agents-postprocessor.test.mts`, `scripts/check-pi-runtime.mts`,
  `Dockerfile`, and `Makefile`.
- Installed Pi docs: `providers.md`, `custom-provider.md`, `extensions.md`, and
  relevant examples under the Pi coding-agent package. Use the actual installed
  version's APIs, not a guessed signature or an old example.
