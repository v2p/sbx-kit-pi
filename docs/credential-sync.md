# Host-only Codex credential synchronization

`sbx-pi credential-sync` updates a Docker service secret without starting Pi. Ordinary launches now call the same synchronizer after explicit enrollment and pass its validated account/expiry JSON to the guest process. See the [integration plan](credential-proxy-plan.md). The checkout is fixture-tested; real enrollment and image deployment remain separate gates.

## Host contract

- Use a trusted launcher checkout and executable path, Linux Secret Service, `sbx`, `busctl` and official Node.js 22.19+. Keep `${CODEX_HOME:-$HOME/.codex}` and `${XDG_STATE_HOME:-$HOME/.local/state}/sbx-pi/credentials/` outside **every** guest-writable mount. The synchronizer cannot attest all mounts.
- Under a host-private lock, read Codex’s `auth.json` without changing it. Require a consistent account and a JWT expiry more than two minutes away. Decoding the claims is not signature verification. Codex alone logs in and refreshes.
- `credential-sync --enroll` is for separately approved first storage of the global `openai-codex` service. It refuses to adopt an existing entry. Later `credential-sync` calls update only the enrolled account. Only the access token goes to `sbx secret set` on stdin; no token in argv, environment, temporary files or diagnostics. No refresh token is needed. Successful stdout is exactly the nonsecret metadata JSON; errors publish no handoff.
- A global secret is a **snapshot**. A Codex refresh does not update it until the next sync. Do not edit the native entry concurrently or add scoped overrides. To change accounts, retire all consumers and their old metadata before separately approved removal and re-enrollment. Guest logout is not global revocation.

## Read-only review and current blocker

`./scripts/credential-check` reports native version, Secret Service availability, global/all-scopes names-only counts, matching keyring metadata and reported disk fallback. It does not open auth files, retrieve secret values, enroll, or start a sandbox. Its JSON is suitable for review; do not share raw listings or credential files. Exit 0 means the observations agree, **not** that enrollment is approved or the backend has been verified.

On the owner’s `sbx 0.55.0` host the counts were 0/0, yet keyring metadata matched `openai-codex`. Its relationship to the native service is unknown. **Do not enroll, adopt or delete it on that evidence.** The separate [synthetic scope experiment](credential-probe.md#native-scope-listing-experiment) also showed that an all-scopes read can *fail* when a scoped override exists; failure must never mean “empty.” The checker is an investigation tool, not another step for every launch. The synchronizer shares its names-only parser and checks reported fallback before writing.

## State and uncertain writes

The host-private `credentials/openai-codex/` directory holds `sync.lock`, `owner.json` (account and pending/ready status) and `metadata.json` (schema version, account ID and expiry in milliseconds). These contain no bearer. Do not mount this directory to hand off metadata.

Invalid source data does not replace a working secret. Before a native write, the synchronizer records `pending` and invalidates the previous handoff. A failed/interrupted write, a disk-fallback warning, or failed post-write verification can mean Docker **already changed the secret**. Refusal is not rollback: do not use the metadata, automatically retry the write, or remove a lock while its process is active. Review host processes, nonsecret bookkeeping and names-only listings. Any decision to retire the service affects all consumers; never remove unrelated secrets, approvals or user data.
