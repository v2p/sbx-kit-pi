# Plan: let Docker manage Pi's Codex bearer

**Published and owner smoke-tested in a test sandbox; rollout incomplete.** The 0.10.0 image is published at `docker.io/vposvistelik/sbx-kit-pi:0.10.0` for `linux/amd64`, with registry digest `sha256:d13b5b2d3134b407c41bc05182afff3ea85bb69dadb92867401d826d150bf5d2`. Runtime smoke tests and all 9 packaged entrypoint tests passed before publication. Do not enroll real credentials or recreate a user's sandbox merely to finish this plan.

## Design: an adapter, not a proxy

| Owner | Job |
| --- | --- |
| Host | Codex owns login and refresh. Read `${CODEX_HOME:-$HOME/.codex}/auth.json` without changing it. Validate account/expiry, then give **only the access token** to `sbx secret set openai-codex` on stdin. One global service, explicit first enrollment, same-account updates only. |
| Docker Sandbox | Native `proxyManaged` bearer injection for `chatgpt.com`. Docker owns the secret store, approvals, network policy and outbound header replacement. No kit proxy or direct keychain writes. |
| Pi | The launcher passes only account ID and finite expiry as process metadata. Pi 1.7.0 reads the account claim from its bearer **before sending**; a plain sentinel fails locally. A small auth extension supplies an unsigned JWT-shaped placeholder. Keep the built-in provider, subscription endpoint and SSE/WebSocket transports. |

No credential mount, refresh token, credential RPC or guest auth fallback. Authorized sandbox processes can still make Codex requests; token isolation is not process-level authorization.

## Current status and next deliverable

- The normal launcher now synchronizes an enrolled host snapshot and passes minimal metadata to the production entrypoint. Passthrough and import code are removed. Old/unrecorded sandbox configurations and existing guest Codex records are refused, not silently used or erased.
- The writer uses Docker's names-only listings before and after writes, checking global/all-scopes agreement and refusing failed/unexpected listings, duplicates or reported disk fallback. It checks Secret Service availability but never scans keyring items. Private pending/lock state prevents automatic retries after uncertain writes.
- Fixture tests exercise normal launch, the production provider/entrypoint, both transports, print/JSON, classifier isolation and TUI compaction. These are mocked-network tests, not Docker/Codex authentication evidence. `make image` also tests the packaged code; build results must be reported separately.
- Standalone Pi 1.7.0 automatic model selection showed an intermittent startup/readiness race in image testing. The kit supplies explicit provider/model defaults, with caller overrides. Keep that canonical entrypoint; no sleeps, retries or dependency patch were added to emulate automatic selection. Launch currently requires a literal native sandbox name so existing configuration can be checked; parameterized names remain available to planning, not launch.

Local tests and image/descriptor smoke tests do not prove native approvals or real Codex acceptance. Names-only checks do not verify the stored token's value or independently attest Docker's backend; see the [host sync contract](credential-sync.md#native-storage-and-verification).

The owner reports successful live session smoke tests after granting `openai-codex.apiKey.domains: [chatgpt.com]`. An old OAuth-only binding did not authorize bearer injection. Transport monitoring remains with the owner; no instrumented proof is claimed. The private environment now declares that API-key binding for native plan approval, and a read-only post-start check refuses to enter Pi without it. Detached startup is not treated as proof of credential approval; host approval files are never edited by the launcher.

**Next: host validation of the native first-run approve/decline flow, then separately approved lifecycle/denial validation.** Reuse the production tests rather than expanding diagnostics or repeating the already observed [synthetic Docker probe](credential-probe.md). Successful fresh SSE/WebSocket substitution and rotation were observed there, not in the fixture tests.

## Before real use: separate host approval

Verify Codex home and synchronization state are outside all guest-writable mounts before real enrollment. Require a running Secret Service and review native failures or fallback warnings; do not retrieve, adopt or delete existing credentials to bypass a refusal. Docker owns the store; arbitrary matching keyring metadata is not an enrollment gate. See the [host sync contract](credential-sync.md).

With separate approval, enroll through the native store, deploy the tested image to an approved test sandbox, and verify real text/tool requests on both transports, classifier/compaction, shared-secret rotation, expiry/removal and binding/network denials. Test existing connections separately: a successful fresh upgrade says nothing about revoking an open WebSocket. Validate fresh and existing sandbox flows before rollout. Recreation deletes sandbox-local data: back it up and obtain approval first.
