# Host-only Codex credential synchronization

**Development checkpoint, not the production authentication cutover.**
`sbx-pi credential-sync` is an explicit host action; ordinary launches do not call
it yet. The workload still uses its existing guest OAuth/import flow. There is
no new guest auth path, metadata mount, provider extension, image change or
credential RPC. Do not treat successful fixture tests as real Docker/Codex proof.
See the [integration plan](credential-proxy-plan.md) for the remaining gates.

## Contract and explicit enrollment

The command requires the Linux host's official Node.js 22.19+ runtime, `sbx`,
`busctl`, and a working Secret Service backend. Keep the launcher checkout and
host executable search path trusted: this code and the selected `sbx` executable
handle the access token. Keep `${CODEX_HOME:-$HOME/.codex}` and
`${XDG_STATE_HOME:-$HOME/.local/state}/sbx-pi/credentials/` outside **every**
sandbox-writable mount, including mounts added later. The code rejects paths
inside its checkout and symlinked state-directory ancestors; it cannot enumerate
or attest all native sandbox mounts. Do not mount the synchronization state,
Codex home, or broad parent directories into a guest.

Help is harmless:

```console
sbx-pi credential-sync --help
./scripts/credential-sync --help
```

The mutating interface, **only after separate host review/approval**, is:

```console
sbx-pi credential-sync --enroll
sbx-pi credential-sync
```

`--enroll` explicitly authorizes initial storage for the single global service
`openai-codex`. It does not adopt/overwrite an existing unowned secret, grant
credential-domain/network approval, or authorize disk fallback. Later calls update
only the enrolled account. There is no per-project service or sandbox scope;
`--sandbox`, arbitrary service names, manual token arguments and `--force` are not
public options. The standalone script exposes the same action without installation.

The synchronizer:

1. Acquires a host-private, bounded-wait lock **before** reading the source, so
   concurrent calls cannot queue older source snapshots behind newer updates.
2. Reads the Codex auth file without modifying it or invoking login/refresh.
   Requires a nonempty JWT-shaped access token, a valid account claim, matching
   `tokens.account_id` when present, and an integer expiration with more than
   two minutes remaining. Decoding claims is not signature verification.
   No refresh token or ID token is needed, selected, stored or transferred.
3. Checks Secret Service ownership; queries only native **names-only** global and
   all-scopes listings, refusing mismatches/visible overrides or ambiguous state.
   Uses Secret Service `Collections`, `Items`, `Attributes` and `Label` metadata
   to identify the service, never `GetSecret`, unlocking or direct keychain writes.
4. Persists a `pending` ownership marker and removes old handoff metadata before
   attempting `sbx --no-input secret set openai-codex`. Only the access token plus
   a newline goes to stdin. Initial enrollment never uses native `--force`;
   same-account updates use it only after matching the host enrollment and native
   existence checks. This is overwrite consent, not a bypass of native bindings.
5. Withholds native stdout/stderr, rejects a reported disk fallback, rechecks the
   keyring metadata and expiration, then atomically publishes nonsecret metadata.
   Native commands have bounded waits/output; their environment excludes ambient
   provider credentials, Node preloads and debug options. Cancellation terminates
   the command group; no mutating command is retried or rolled back automatically.

A running keyring alone is not proof of Docker's backend. The pre/post metadata
checks are supporting evidence, **not an independent backend trace**. In
particular, unexpected disk fallback can be reported **after** a native write;
refusal cannot undo that write. The command leaves the outcome for host review,
not automatic secret deletion. Validate backend selection with the approved
synthetic probe before authorizing real enrollment.

## Nonsecret state and consistency

Under the private service directory
`$XDG_STATE_HOME/sbx-pi/credentials/openai-codex/` (default state home
`~/.local/state`):

- `owner.json`: schema version, enrolled account ID and `pending`/`ready` status.
  This is local ownership bookkeeping, not a second token store or cryptographic
  proof of the current native secret's account.
- `metadata.json`: exactly `schemaVersion: 1`, `accountId`, and finite
  `expiresAt` in milliseconds. It contains no token, signature, token hash or
  refresh material. Account metadata still deserves privacy.
- `sync.lock`: the active process ID, never a credential. The command waits up
  to 30 seconds; it does not steal or automatically remove a stale lock.

State directories use mode 0700 and JSON files mode 0600. Publication uses private
same-directory temporary files, fsync and atomic rename. Only the owning lock is
released. Symlinks/nonregular/private-state files with unsafe permissions and
orphaned/inconsistent metadata are refused without native writes. Temporary
state files never contain credentials.

A malformed, missing, expired or account-conflicting source leaves a working
native secret and its existing metadata unchanged. Once a native mutation may
have started, failure invalidates handoff metadata and restores the ownership
marker to `pending`, including publication failures after native success. An
unexpected directory at the metadata path is preserved, not recursively deleted.
If even this private bookkeeping cannot be written, the command retains its lock
and warns not to use handoff metadata. Subsequent calls refuse rather than guessing
what was stored. Interruptions and crashes can leave a stale lock too. Inspect the host processes, names-only native
listings and private **nonsecret** state; never share token-bearing listings or
auth files. Do not remove a lock while its process is active. There is no automatic
recovery/adoption flag. After deciding to retire the uncertain service, stop its
consumers and explicitly remove its global secret and only this service's
bookkeeping, then deliberately enroll again. Never remove unrelated credentials.

One global secret means one shared upstream account. An account change is refused,
not silently applied to active sandboxes with old account headers. Stop/retire
all affected consumers and their old account metadata before explicit host-side
removal/re-enrollment. Manual native edits are outside the synchronizer's lock;
do not concurrently mutate this service or use its ownership marker to adopt a
manually replaced credential. No scoped override is deleted automatically.

Docker stores a snapshot: a later Codex refresh does not update the stored literal
secret. Synchronize again explicitly. Finite metadata must cause future Pi auth
to fail on expiry; there is no guest or background refresh owner. Established
WebSocket rotation/revocation remains unverified. Removing the global secret
affects every consumer, but is not proof that established connections ended.
Guest logout and removing a native binding are not global-secret revocation.

## Validation and remaining host gates

```console
node --test tests/codex-credential-sync.test.mts tests/credential-keyring-check.test.mts
```

Tests use disposable homes and fixture `sbx`/`busctl` executables with generated
synthetic tokens. They never open actual credentials, create a native service,
change trust/approvals, start/recreate a sandbox, or modify the installed runtime.
They cover source preservation, stdin/env/argv isolation, minimal metadata,
source failures, ownership/account gates, output redaction, concurrent ordering,
lock safety, cancellation, uncertain writes, fallback refusal and bounded commands.
Other tests preserve side-effect-free help, configuration, planning and completion.

The owner characterized one same-name override on `sbx v0.55.0` using the
[synthetic scope experiment](credential-probe.md#native-scope-listing-experiment):
global/sandbox/all-scopes counts were **1/0/1**, then **1/1/unavailable (exit 1)**
while both entries existed, then **1/0/1** after the owned scoped entry was removed.
Both explicit scopes were visible; the all-scopes query failed and recovered
rather than returning a successful deduplicated list. The native cause remains
unclassified. The strict duplicate-preservation probe correctly exits nonzero;
this result is not a full probe PASS or proof for every scoped configuration.

The synchronizer already refuses **any failed query** before updating the secret;
fixtures verify unchanged source/ready state and no native write in this case.
Never treat a read failure as empty output, skip the all-scopes check, or add an
overwrite workaround. No further mutating rerun is needed just to repeat this
observed case. Use read-only `--scope-status` for resource inspection, not automatic
cleanup or retries. Real backend selection, enrollment, rotation and approval
failure still need separately approved host execution. The complete linked v3
credential specification remains unavailable (the upstream raw URL returned 404).
No production guest metadata handoff or combined Pi + Docker + Codex request has
been validated. The eventual cutover must replace the old passthrough/import in
one path, preserve unrelated guest credentials, and explicitly handle existing
Codex OAuth records; this host-side checkpoint does not erase them.
