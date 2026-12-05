# Codex authentication

The kit uses your ChatGPT/Codex subscription, not OpenAI API-key billing. Codex
owns login and refresh on the host; Docker stores and injects an access-token
snapshot; Pi receives only account ID and finite expiry. There is no guest login,
auth-file import, credential RPC, or kit proxy.

## Setup and everyday use

On the Linux host, use a trusted launcher checkout, official Node.js 22.19+,
`sbx`, `busctl`, and a running Secret Service. Sign in with Codex on the host.
Before enrollment, ensure `${CODEX_HOME:-$HOME/.codex}` and
`${XDG_STATE_HOME:-$HOME/.local/state}/sbx-pi/credentials/` are outside **every**
guest-writable mount. The synchronizer checks against its checkout, but cannot
attest all mounts. Keep host approval/configuration files private too.

For approved first setup:

```console
sbx-pi credential-sync --enroll
cd ~/Projects/my-project
sbx-pi
```

`--enroll` explicitly authorizes first storage of the global `openai-codex`
service. It refuses to adopt an existing entry or switch accounts. Storing a
snapshot does not grant permission to inject it; review Docker's separate
[binding approval](#docker-binding-approval) when launching.

Ordinary launches synchronize automatically. To update the snapshot without
starting Pi or loading project configuration/RPC, use:

```console
sbx-pi credential-sync
```

This is the only credential-management command supplied by the kit. It accepts
only `--enroll` or help, not manual tokens, project or sandbox scopes. Successful
stdout is nonsecret account/expiry JSON; errors publish no handoff. After expiry,
use Codex on the host to refresh, then relaunch via `sbx-pi`. A host refresh or
standalone sync does not replace metadata in an already-running Pi process.

## Docker binding approval

The private launcher environment requests `openai-codex.apiKey` for
`chatgpt.com` through Docker's native plan. Review it with `sbx-pi plan-show`
after creating project YAML. Launch never forces approval or edits the host's
`${XDG_CONFIG_HOME:-$HOME/.config}/sbx/credentials.yaml`. The required approved
entry is:

```yaml
bindings:
  openai-codex:
    apiKey:
      domains:
        - chatgpt.com
```

The bearer is an OAuth access token, but Docker's injection mechanism is
**API-key**: an `oauth` approval alone is insufficient. Preserve unrelated
approvals. After native startup, a read-only check prevents Pi from starting if
this binding is absent, wrong-domain, OAuth-only or unreadable. Detached startup
is not proof of approval. For an existing sandbox whose bindings are not
re-provisioned, explicitly review/approve this entry on the host, then relaunch.
Do not re-enroll or recreate merely to repair approval.

## Synchronization and storage safety

- Read `${CODEX_HOME:-$HOME/.codex}/auth.json` without changing it. Require a
  consistent account and a JWT expiry more than two minutes away. Decoding claims
  is not signature verification; Docker/Codex validate the bearer. The kit never
  logs in, refreshes, or uses the refresh token.
- Under a private lock, send only the access token to `sbx --no-input secret set
  openai-codex` on stdin. Owned same-account updates add `--force`; enrollment
  does not. No token goes in argv, environment, temporary files or diagnostics.
- Docker owns storage. It documents Linux Secret Service with automatic disk
  fallback. The synchronizer requires the service to be running and refuses
  reported fallback; it never scans keyring items or writes the keychain directly.
- Before writing, global and all-scopes names-only listings must agree: zero
  entries for enrollment, exactly one for an owned update. After writing, both
  must identify exactly one entry before metadata is published. Failed reads,
  unexpected names, duplicates and scope differences are refused. Do not edit the
  native entry concurrently or add scoped overrides.

These checks confirm native listing state, not the stored token's value or a live
authenticated request. Service availability and no reported fallback are not an
independent backend attestation. See Docker's [storage documentation](https://docs.docker.com/ai/sandboxes/configuration/credentials/#where-secrets-are-stored).

For local read-only review, use Docker's names-only interface directly:

```console
sbx --no-input secret ls --global --service openai-codex --quiet
sbx --no-input secret ls --service openai-codex --quiet
```

A failed read is unavailable, never evidence of absence. Do not retrieve secret
values or share raw auth files, keyring contents, or unrelated listings.

## Guest behavior

The launcher passes `SBX_PI_CODEX_METADATA` as process-scoped JSON with exactly
`schemaVersion`, `accountId`, and `expiresAt` (milliseconds). No auth file or
private synchronization state is mounted. The entrypoint validates metadata and
refuses an existing Codex record in the selected Pi agent directory without
refreshing, deleting or replacing it; unrelated credentials/settings survive.

The bundled adapter supplies an unsigned, nonsecret JWT-shaped placeholder
because Pi decodes the account claim before sending. Pi keeps its built-in
`openai-codex` provider, subscription endpoint and SSE/WebSocket transports;
Docker substitutes the real bearer outside the guest. The resolver rechecks
expiry on every request. An authorized or compromised sandbox can still make
Codex requests: token isolation is not process-level authorization.

## State and uncertain writes

The host-private `credentials/openai-codex/` directory holds `sync.lock`,
`owner.json` (account and pending/ready status) and `metadata.json` (schema version,
account ID and expiry). None contains a bearer. Do not mount this directory.

Invalid source data does not replace a working secret. Before a native write,
the synchronizer records `pending` and invalidates the previous handoff. A failed
or interrupted write, fallback warning, or failed post-write verification can
mean Docker **already changed the secret**. Refusal is not rollback: do not use
the handoff, automatically retry the write, or remove a lock while its process
is active. Review host processes, nonsecret bookkeeping and names-only listings.
The kit provides no automatic recovery or state-reset command.

## Rotation, accounts and sign out

One global snapshot serves every consumer. A Codex refresh reaches Docker only
on the next sync; relaunch Pi to receive current metadata. Secret-value changes
do not require recreation, but revocation of established WebSockets has not been
verified. Do not treat rotation/removal as proof that an open connection stopped.

Guest `/logout` is not global revocation. After stopping affected consumers,
explicitly remove the global secret with host `sbx secret rm openai-codex` only
if intended. To change accounts, retire all consumers and old metadata before
separately approved removal of the service and its ownership bookkeeping, then
re-enroll. This affects every consumer; never delete unrelated secrets, approvals
or user data. Binding approval is separate from stored secret state.

See [development validation](development.md#credential-validation) for evidence
and remaining host checks. Enrollment, publication, deployment and recreation
require separate approval; recreation deletes sandbox-local data.
