# Host-only Codex credential synchronization

`sbx-pi credential-sync` updates a Docker service secret without starting Pi. Ordinary launches now call the same synchronizer after explicit enrollment and pass its validated account/expiry JSON to the guest process. See the [integration plan](credential-proxy-plan.md). The checkout is fixture-tested; real enrollment and image deployment remain separate gates.

## Host contract

- Use a trusted launcher checkout and executable path, a running Linux Secret Service, `sbx`, `busctl` and official Node.js 22.19+. Keep `${CODEX_HOME:-$HOME/.codex}` and `${XDG_STATE_HOME:-$HOME/.local/state}/sbx-pi/credentials/` outside **every** guest-writable mount. The synchronizer cannot attest all mounts.
- Under a host-private lock, read Codex’s `auth.json` without changing it. Require a consistent account and a JWT expiry more than two minutes away. Decoding the claims is not signature verification. Codex alone logs in and refreshes.
- `credential-sync --enroll` is for separately approved first storage of the global `openai-codex` service. It refuses to adopt an existing entry. Later `credential-sync` calls update only the enrolled account. Only the access token goes to `sbx secret set` on stdin; no token in argv, environment, temporary files or diagnostics. No refresh token is needed. Successful stdout is exactly the nonsecret metadata JSON; errors publish no handoff.
- A global secret is a **snapshot**. A Codex refresh does not update it until the next sync. Do not edit the native entry concurrently or add scoped overrides. To change accounts, retire all consumers and their old metadata before separately approved removal and re-enrollment. Guest logout is not global revocation.

## Native storage and verification

[Docker documents](https://docs.docker.com/ai/sandboxes/configuration/credentials/#where-secrets-are-stored) Linux Secret Service as its credential store, with automatic disk fallback when the service is unavailable. The synchronizer checks Secret Service availability once and refuses reported fallback on any native command. Docker owns storage and retrieval; the synchronizer and read-only checker never enumerate keyring items or treat matching labels/attributes as ownership evidence.

Before writing, successful names-only `sbx secret ls` calls for the global and all-scopes service must agree: zero entries for first enrollment, exactly one for an owned update. After writing, both listings must identify exactly one entry before metadata is published. Failed reads, unexpected names, duplicate entries and scope differences are refused. These checks confirm native listing state, not the stored token's value or a live authenticated request. Availability and absence of a fallback warning are not an independent backend attestation. Do not edit the native entry or scopes concurrently.

The [synthetic scope experiment](credential-probe.md#native-scope-listing-experiment) showed that an all-scopes read can *fail* when a scoped override exists; failure must never mean “empty.” No existing native secret is automatically adopted or deleted. Unrelated keyring items are left untouched.

## Credential approval

Synchronization stores the snapshot; it does not authorize its use. The launcher's private environment requests the `openai-codex` API-key binding for `chatgpt.com` through Docker's native approval plan, then checks the saved approval before entering Pi. OAuth-only approval is not enough. The launcher never writes host approval files or forces acceptance; see [launch approval](configuration.md#native-environments) for the startup flow.

## Read-only review

`./scripts/credential-check` reports native version, Secret Service availability, global/all-scopes names-only counts and reported disk fallback. It does not open auth files or enrollment state, inspect keyring items, retrieve secret values, enroll, or start a sandbox. Its JSON is suitable for review; do not share raw listings or credential files. Exit 0 means the observations agree, **not** that enrollment is approved or that the backend, private paths or source account have been independently verified. This optional checker is not another step for every launch.

## State and uncertain writes

The host-private `credentials/openai-codex/` directory holds `sync.lock`, `owner.json` (account and pending/ready status) and `metadata.json` (schema version, account ID and expiry in milliseconds). These contain no bearer. Do not mount this directory to hand off metadata.

Invalid source data does not replace a working secret. Before a native write, the synchronizer records `pending` and invalidates the previous handoff. A failed/interrupted write, a disk-fallback warning, or failed post-write verification can mean Docker **already changed the secret**. Refusal is not rollback: do not use the metadata, automatically retry the write, or remove a lock while its process is active. Review host processes, nonsecret bookkeeping and names-only listings. Any decision to retire the service affects all consumers; never remove unrelated secrets, approvals or user data.
