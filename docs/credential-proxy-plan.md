# Plan: let Docker manage Pi's Codex bearer

**Checkout integrated and locally tested; not deployed or live-validated.** The 0.10.0 image is built/smoke-tested locally but not published. Do not enroll real credentials or recreate a user's sandbox merely to finish this plan.

## Design: an adapter, not a proxy

| Owner | Job |
| --- | --- |
| Host | Codex owns login and refresh. Read `${CODEX_HOME:-$HOME/.codex}/auth.json` without changing it. Validate account/expiry, then give **only the access token** to `sbx secret set openai-codex` on stdin. One global service, explicit first enrollment, same-account updates only. |
| Docker Sandbox | Native `proxyManaged` bearer injection for `chatgpt.com`. Docker owns the secret store, approvals, network policy and outbound header replacement. No kit proxy or direct keychain writes. |
| Pi | The launcher passes only account ID and finite expiry as process metadata. Pi 1.7.0 reads the account claim from its bearer **before sending**; a plain sentinel fails locally. A small auth extension supplies an unsigned JWT-shaped placeholder. Keep the built-in provider, subscription endpoint and SSE/WebSocket transports. |

No credential mount, refresh token, credential RPC or guest auth fallback. Authorized sandbox processes can still make Codex requests; token isolation is not process-level authorization.

## Current status and next deliverable

- The normal launcher now synchronizes an enrolled host snapshot and passes minimal metadata to the production entrypoint. Passthrough and import code are removed. Old/unrecorded sandbox configurations and existing guest Codex records are refused, not silently used or erased.
- The writer shares names-only validation with the checker and refuses failed/unexpected listings or a reported disk fallback before mutation. Private pending/lock state prevents automatic retries after uncertain writes.
- Fixture tests exercise normal launch, the production provider/entrypoint, both transports, print/JSON, classifier isolation and TUI compaction. These are mocked-network tests, not Docker/Codex authentication evidence. `make image` also tests the packaged code; build results must be reported separately.
- Standalone Pi 1.7.0 automatic model selection showed an intermittent startup/readiness race in image testing. The kit supplies explicit provider/model defaults, with caller overrides. Keep that canonical entrypoint; no sleeps, retries or dependency patch were added to emulate automatic selection. Launch currently requires a literal native sandbox name so existing configuration can be checked; parameterized names remain available to planning, not launch.

`./scripts/check` passed: audits, format/lint/types, 261 tests (4 skipped: three Zsh and native GTK), image build/runtime smoke tests, all 9 packaged entrypoint cases, and v3 workload/example descriptor builds. These local results do not prove native approvals or real Codex acceptance.

**Next: resolve the host store question below, then separately approved enrollment/deployment/live validation.** Reuse the production tests rather than expanding diagnostics or repeating the already observed [synthetic Docker probe](credential-probe.md). Successful fresh SSE/WebSocket substitution and rotation were observed there, not in the fixture tests.

## Before real use: separate host approval

On the tested host, native listings showed zero `openai-codex` entries but keyring metadata matched the name. A label match does not establish backend or ownership. **Keep real enrollment blocked** until the store relationship and private paths outside all guest-writable mounts are verified. Do not retrieve, adopt or delete the item, or relax the check. See the [host sync contract](credential-sync.md).

With separate approval, enroll on the verified backend, deploy the tested image to an approved test sandbox, and verify real text/tool requests on both transports, classifier/compaction, shared-secret rotation, expiry/removal and binding/network denials. Test existing connections separately: a successful fresh upgrade says nothing about revoking an open WebSocket. Validate fresh and existing sandbox flows before rollout. Recreation deletes sandbox-local data: back it up and obtain approval first.
