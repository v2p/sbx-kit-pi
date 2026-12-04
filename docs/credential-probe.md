# Synthetic host credential probe

This is the runbook for the synthetic Docker experiment, not part of Pi startup.
The baseline has already been observed; no rerun is needed for offline integration. It uses no Codex/OpenAI credentials or external
echo service. The host owner has approved the baseline disposable sandbox,
global synthetic service secret, and local endpoint named
`sbx-pi-credential-probe`. The optional scope-listing check adds a scoped secret
under that same name and requires separate host review/approval; baseline
approval is not authorization for this additional mutation.

## Verified native baseline

The host owner reported all ten PASS results: HTTPS/SSE and WebSocket header
replacement with declared, opaque, and JWT-shaped non-secret bearers; an owned
global secret update reached fresh connections in the same sandbox without
recreation. Authenticated cases observed the expected stored synthetic bearer
and an intercepted certificate matching `localhost`.

After removal, both transports returned `401` with `upstream-auth=other` and
`tls-peer=endpoint-direct`: the non-secret placeholder reached the endpoint and
was rejected. This is authentication failure, **not** pre-egress suppression.
Denied bindings/network, scoped-override transport precedence, multi-sandbox sharing,
established WebSocket reuse, and real Pi/Codex integration remain untested.
See [the implementation plan](credential-proxy-plan.md) for the next gates.

## Host TLS prerequisite

The probe requires mkcert with an **existing CA already trusted by Docker's
upstream verifier**. It checks the existing CA's public certificate and signing
key metadata before issuing a temporary leaf. The CA must be outside the
checkout and all sandbox-mounted workspaces. The probe never creates/installs a
CA, changes trust stores, or restarts the daemon.

The successful native run verifies acceptance of this mkcert-issued endpoint
on the tested host, not merely completion of installation. Other hosts or CA
profiles must establish their own trust; installation alone does not prove a
running proxy reloaded its cached roots. Credential keyring storage and X.509
server trust are separate systems.

## Host mkcert preparation

`Makefile.mkcert` provides independent manual targets for a Debian/Ubuntu host.
The main release Makefile is unchanged. Run as your normal host user, **not**
`sudo make`; package installation and mkcert request elevation when necessary.
The default target only prints help and requires no Node/npm dependencies.

```bash
make -f Makefile.mkcert
make -f Makefile.mkcert mkcert-install
make -f Makefile.mkcert ca-show
make -f Makefile.mkcert ca-install
```

Check that the CA directory shown by `ca-show` is outside every sandbox-mounted
workspace. Never copy or commit its `rootCA-key.pem`. Existing `CAROOT`
configuration is preserved; these targets do not relocate or delete CA files.

`ca-install` requires typing `yes` and sets `TRUST_STORES=system` for mkcert:
it trusts the development CA host-wide for applications using the system
store, **not just this probe or localhost**, without installing it into browser/
NSS or Java stores. It does not restart Docker or run a test.

Only if Docker needs its cached roots reloaded, at a separately approved time:

```bash
make -f Makefile.mkcert daemon-restart
```

This also requires typing `yes`, warns about disruption to **all running
sandboxes**, and is never a dependency of any setup target.

To remove system trust later, if no other projects depend on this CA:

```bash
make -f Makefile.mkcert ca-uninstall
```

Removal requires confirmation, leaves CA files intact, and does not change
browser/Java trust or automatically restart anything. Running processes may
retain cached trust until reloaded.

**These targets only prepare the host.** The probe uses the existing mkcert CA
to issue a fresh endpoint leaf/keypair in its private temporary directory and
removes that pair during cleanup. The persistent CA files are left untouched.
No setup target runs automatically as part of a probe.

## Run on the host

After completing the host TLS prerequisite above, run the probe interactively.
Read-only `--help`, `--binding-check` and `--scope-status` need no host credential
or CA operations; `--scope-status` uses only native names-only listings.

Requires the checkout's installed dependencies, official Node.js 22.19+ with
TypeScript stripping, Docker Sandboxes (`sbx`), mkcert, `busctl`, and a running
Secret Service. Use an interactive terminal:

```bash
./scripts/credential-probe --help
./scripts/credential-probe --run
```

The script:

1. Checks Secret Service and refuses an existing probe sandbox or matching
   secret in **any** scope. It never uses the production `openai-codex` service.
2. Reads mkcert's existing public CA certificate and checks signing-key metadata
   without reading/copying that CA key. Missing or workspace-local CA material
   aborts without creating a CA. It asks mkcert to issue a fresh non-CA leaf for
   `localhost`, `host.docker.internal`, and `127.0.0.1` in a private host temporary
   directory outside the checkout, and verifies its signature against the
   existing issuer. The HTTPS/WebSocket endpoint listens on **127.0.0.1 only**,
   on a random port.
   It records authentication categories, never raw headers or bearer values,
   and returns fixed data, never credentials. It forwards no requests.
3. Stores a random synthetic token through `sbx secret set` stdin, without
   overwrite flags. A Docker disk-fallback notice aborts the probe. Verify the
   newly created record using the metadata-only CLI check below or an existing
   keyring UI, **without opening or sharing its value**. Answer `y` only after
   identifying it. Otherwise the script stops and cleans up.
4. Creates a mountless test workload (1 CPU, 1 GiB memory) from the current kit
   image, replacing Pi with a zero-second `sleep`. It then launches the existing
   named sandbox through **`sbx run`** before using `sbx exec`, so native runtime
   initialization is exercised. The long-running capability retains the sandbox
   between sessions. No workspace, host auth file, shared skills, SSH capability,
   or MCP servers are requested. The synthetic credential route declares both
   `host.docker.internal` and its host-side canonical name `localhost` for the
   same endpoint. Docker must natively approve both API-key domains. Approve
   only this synthetic service's request; the script never edits approvals or
   forces their acceptance. After launch it verifies that both exact names are
   listed and otherwise stops **before sending transport requests**. **Never
   enter a real credential in any probe prompt.** The TLS key is outside the kit
   build context.
5. Sends standalone guest code via `sbx exec` stdin. The endpoint's **public
   certificate only** is passed in the process-scoped
   `SBX_PI_PROBE_ENDPOINT_CERT_B64` variable. The client verifies that it is a
   non-CA leaf for the test hostname, then adds it only to that TLS connection's
   trust anchors alongside normal roots and Docker's proxy CA when supplied.
   Node's `allowPartialTrustChain` permits anchoring the CA-issued leaf itself;
   the mkcert issuer CA is **not** imported into the guest. Certificate validity
   and hostname checks remain enabled. No trust store or global TLS setting is
   changed, and both endpoint and CA private keys stay on the host. The request URL, CONNECT authority, TLS SNI,
   and HTTP Host all use canonical **`localhost:<port>`**. Docker's forward
   proxy is used explicitly, so this is the proxy host's loopback endpoint,
   **not** a direct connection to the guest's loopback. `NO_PROXY` is not used to
   bypass the proxy; certificate/hostname verification remains enabled.
6. Checks POST/SSE and a WebSocket upgrade plus receipt of a fixed text frame.
   Guest bearer hashes are compared against host synthetic tokens to detect
   accidental raw-token exposure. A peer-certificate hash classifies whether
   TLS was intercepted. Success requires a different peer certificate **and**
   the expected authentication at the host endpoint; a successful request or a
   different certificate alone is insufficient.
7. Tries deliberately non-secret opaque/JWT-shaped request bearers to observe
   whether service injection depends on placeholder shape. These optional
   experiments do not configure Pi, create OAuth records, or introduce refresh
   credentials. Their failures remain visible without stopping baseline tests.
8. Rotates its **own synthetic token only**, using `--force` for that known-owned
   test entry. New connections from the same existing sandbox must use the new
   value. It then removes the secret and expects authentication to fail safely
   (401/403, or no guest sentinel and no outgoing request).

On a required transport failure, the script collects only this sandbox's native
network-policy table (`sbx policy log sbx-pi-credential-probe --type network
--limit 10`) **before cleanup**. The table shows matching rules, destinations,
and proxy paths, not request headers. Known synthetic token values are redacted
even if unexpectedly present. A log failure does not hide the original transport
failure or prevent cleanup; raw CLI error bodies remain withheld. The log can
retain previous runs under the same sandbox name, so compare only the current
port printed beside the log; rows for other ports are not this attempt. A
current-run endpoint summary reports TCP connections, completed TLS handshakes,
HTTP requests, and fixed TLS-error categories, never peer input or raw errors.

Share the PASS/FAIL lines, this scoped policy log, and any error summary. Do not share real auth files,
keyring values, or unrelated secret listings. No result from this script alone
establishes compatibility with Pi's provider or the AGENTS classifier.

## Native scope-listing experiment

The host synchronizer compares global and all-scopes names-only listings and
refuses **any failed query** before updating the secret. Documentation does not
establish duplicate-name handling. The owner supplied these native results on
`sbx v0.55.0` (`4e3a1998da25c1634f14e4c6ddc6ccefc9904449`):

| Stage | Global | Sandbox | All scopes |
| --- | --- | --- | --- |
| Global only | 1 | 0 | 1, exit 0 |
| Scoped entry added; `set` exited 0 | 1 | 1 | Unavailable, exit 1 |
| Owned scoped entry removed | 1 | 0 | 1, exit 0 |

Both entries are independently visible through explicit scope filters. The
all-scopes read **fails while both exist and recovers after scoped removal**;
there is no successful all-scopes result showing silent deduplication. Its
underlying error remains `UNCLASSIFIED_NATIVE_FAILURE`, with native output
withheld. This is native behavior characterization, not a diagnosis of Docker's
implementation or proof for other configurations/versions.

The probe correctly exits nonzero: its strict duplicate-preserving listing test
did not pass. Do not turn that failure into a PASS or relax the synchronizer.
The existing synchronizer fails closed on this error; fixture coverage confirms
no native write or ready-state/source changes. No further mutating rerun is
needed merely to repeat this case. Real enrollment, backend validation and
production Pi cutover remain separate approval/validation steps.

After reviewing and separately approving the additional **synthetic scoped
secret** operation, run interactively on the host:

```bash
./scripts/credential-probe --run --check-scopes
```

This retains the baseline prerequisites, native approvals, endpoint, and cleanup.
It uses only the sandbox/service `sbx-pi-credential-probe`; it never opens Codex/Pi
auth files or touches `openai-codex`. It refuses pre-existing probe resources,
creates the mountless baseline sandbox and global synthetic secret, then:

1. Requires one global row, no sandbox-scoped row, and one all-scopes row.
2. Stores a different synthetic value through stdin with
   `sbx --no-input secret set sbx-pi-credential-probe --sandbox sbx-pi-credential-probe`.
   No overwrite flag, manual token argument, or production secret is used.
3. Requires one global row, one sandbox-scoped row, and **two** all-scopes rows
   containing the same service name. Deduplication must not hide the override.
4. Removes only its scoped entry with the explicit `--sandbox` selector and
   requires the original global-only counts again. If a listing exits nonzero,
   its count is **unavailable**, not zero; independently successful reads remain
   visible with their stage/selector. After a successful scoped write, a bounded
   read failure still permits the already-owned scoped removal and the distinct
   post-removal observations. No failed read is retried in the same state and no
   failed mutation is retried. The experiment still fails overall if any stage
   failed, even when post-removal reads recover. It removes the override
   **before** native runtime activation or any transport test; the ordinary
   baseline continues only if every stage passed.

All three reads use `sbx --no-input secret ls --service sbx-pi-credential-probe
--quiet`, with `--global`, `--sandbox sbx-pi-credential-probe`, or no scope flag.
Only fixed categories/counts are printed, never native secret output. A fully
successful duplicate-preserving listing test would produce these summaries
(**not** the observed result for this host):

```text
PASS: secret-scopes, global-only; global=1, sandbox=0, all=1, names=expected
PASS: secret-scopes, with-override; global=1, sandbox=1, all=2, names=expected
PASS: secret-scopes, after-scoped-removal; global=1, sandbox=0, all=1, names=expected
```

Any mismatch, unknown output, native denial, or reported disk fallback stops
before transport requests. Owned scoped cleanup precedes sandbox/global cleanup.
Failed or interrupted mutations are not retried; an uncertain result requires
manual inspection before rerunning, including whether native sandbox deletion
also removed its scoped entry. No unrelated override or approval is changed.

Share all `secret-scope-read` and `secret-scopes` lines and the final summary,
not raw listings. These observations do not test transport override precedence,
real backend enrollment, other CLI versions or production Pi integration.
The supplied run verified removal of the scoped entry while its global entry
still existed; final sandbox/global removal has not been independently re-listed
for that attempt. Earlier read-only status snapshots reported no probe resources.
The ordinary `--run` does not create any scoped secret.

### Inspect after a failed scope experiment; do not retry yet

The endpoint-stopped message is not proof that every native resource was removed.
Do not add `--force`, retry storage, or delete an unknown scoped entry to work around
the exit status. First run these read-only commands on the host:

```bash
./scripts/credential-probe --scope-status
```

`--scope-status` requires Node, checkout dependencies and `sbx`; it does not invoke
mkcert or busctl, or require a keyring-confirmation prompt or terminal. It reports
this probe sandbox's presence, global/all-scopes names-only counts, and its
sandbox-scoped count only when the
sandbox exists (`null` otherwise). Unknown listing content is marked unexpected,
not printed or treated as absence. Orphaned scoped entries are still checked by
the all-scopes query. The command never writes, cleans up, retries, recreates a
sandbox, reads Codex/Pi auth files or changes approvals. Its snapshot is not a
transactional record: even empty results do not prove a failed write never
occurred or authorize a new mutating attempt.

Share the status JSON, not raw secret listings or values. Version/help have
already been supplied for the tested host; they did not identify this read failure.
A retained probe resource requires deliberate host inspection before any cleanup.
A future, separately approved attempt now reports each listing's stage, selector,
count or unavailability, plus a fixed failure category (or
`UNCLASSIFIED_NATIVE_FAILURE`), withholding raw
stdout/stderr and arguments. These categories are diagnostic clues, not proof
of the cause or mutation outcome. In particular,
`CONFIRMATION_OR_OVERWRITE_REQUIRED` is **not permission to add `--force`**.
No automatic retry, adoption, or broader cleanup has been added.

## Keyring verification without a GUI

Leave the probe paused at its keyring question. In a **second host terminal**
from this checkout, run:

```bash
./scripts/credential-keyring-check
```

This queries only Secret Service collection/item metadata through `busctl`
(`Collections`, `Items`, `Attributes`, and `Label`). It never retrieves secrets,
unlocks collections, modifies records, or prints unrelated metadata. No
Docker-specific attribute names are guessed. If it reports `FOUND`, answer `y`
in the waiting probe terminal. If it reports `NOT FOUND` or `INCONCLUSIVE`, leave
the probe paused and share that summary, or answer `n` to abort with cleanup.
Do not restart the probe while its first invocation is still running.

For an `INCONCLUSIVE` result, rerun only the read-only helper with diagnostics:

```bash
./scripts/credential-keyring-check --diagnose
```

This reports operation names, counts, and a sanitized failure category (for
example `Collection[1].Items` or `Item[42].Attributes`). It does not print object
paths, labels, attributes, secret values, or raw busctl error bodies. Share that
output while leaving the main probe paused; an inspection error is not evidence
that Docker used disk storage.

Docker could use opaque or aggregated keyring records whose metadata does not
contain the service identifier. A negative result is therefore **inconclusive**,
not proof of disk storage. This check is identification by metadata, not an
independent attestation of Docker's storage implementation.

`secret-tool lookup` retrieves a secret value, and `secret-tool search` can also
print secret values. Neither is needed here; do not dump their output into the
agent session. The required lookup attributes are backend-specific, not
necessarily `service=sbx-pi-credential-probe`.

## TLS and routing limitations

The client trusts the generated public leaf **for its test connection only**;
unrelated certificates, expired leaves, CA inputs, wrong hostnames, and
private-key material remain rejected. Request identity uses the canonical `localhost` name
consistently rather than accepting a certificate for a different URL hostname.
There is no custom hostname-validator override or automatic host-name fallback.

The probe does **not** modify host/guest trust stores or daemon/global settings,
restart Docker, or disable TLS verification. Docker's own upstream TLS validation
may still reject the local certificate; the script does not change it. Report
any remaining error and the `proxy-ca` diagnostic rather than installing a CA or
bypassing verification. Do not use `curl -k`,
`NODE_TLS_REJECT_UNAUTHORIZED=0`, or replace the system CA bundle.

`tls-peer=endpoint-direct` means the guest received the endpoint's exact public
certificate through the CONNECT tunnel: TLS was not intercepted on that route,
so the proxy cannot rewrite its encrypted HTTP headers. This remains a failed
substitution test, even though the endpoint can now be reached. It may be a
local-route bypass, not a limitation of injection for external provider hosts.
An alternative interceptable destination needs review, not automatic DNS,
network-policy, listener-exposure, or trust changes. `different-certificate` is
consistent with interception but is not by itself proof of Docker substitution.

`tls-names` lists only matches against the known probe names (`localhost`,
`host.docker.internal`, `127.0.0.1`), never arbitrary peer SANs, subjects, issuers,
or raw certificates. `none` means no known name matched; `unknown` means no peer
certificate was available. For hostname-validation errors, Node's public peer
certificate is inspected from the error object without dumping its message.
`stage` distinguishes `proxy-connect`, `endpoint-tls`, `endpoint-http`, and
preflight errors. A TLS failure is never a successful substitution result.

The native policy log may retain older runs under the same sandbox name. An old
`forward-bypass` row on another port does **not** describe the current attempt.
If the current port has no row after a TLS failure, its proxy path is unverified;
use certificate diagnostics rather than inferring it from historical rows.

A current-port `forward` row plus a different, validated `localhost` certificate
shows active TLS interception. It does **not** prove credential injection if the
request fails before reaching the endpoint. A `502` can indicate failure on the
proxy-to-server leg, independently of the already verified guest-to-proxy leg.

For HTTPS 502 responses, the client inspects a bounded body **in memory only**
and emits a closed `proxy-error` category: upstream TLS trust/name failure,
connection refusal, DNS failure, timeout, generic TLS failure, or unclassified.
It never prints/saves the body or captures substrings into diagnostics. This is
best-effort classification, not independent proof of a host trust-store state.
The endpoint counters help distinguish no TCP contact from a TLS failure or a
request that reached HTTP. Counters are cumulative for the current run and are
not authentication evidence.

If the proxy reports `UPSTREAM_TLS_UNTRUSTED`, stop for review. Trusting the
leaf in the guest does **not** configure Docker's upstream certificate verifier.
The local endpoint needs a certificate already trusted by that verifier, or a
separately approved host trust setup. Do not install a CA, run the whole probe
as root, or disable verification. A shared daemon restart may be needed after a
host trust change and can disrupt other sandboxes; it requires separate approval.

To inspect only this service's saved native approval metadata independently
(it survives ordinary probe cleanup):

```bash
./scripts/credential-probe --binding-check
```

This read-only command reads `sbx/credentials.yaml` under the host's
`XDG_CONFIG_HOME` (default `~/.config`) and prints only the test service's API-key
and OAuth approved domains. It never reads stored secrets, invokes a keyring,
rewrites approval records, creates a sandbox, or changes network policy. Share
its JSON output; an absent approval file is reported explicitly. The probe
requires an **API-key mechanism** binding, even though its value is a synthetic
bearer token. OAuth approval alone does not grant that mechanism.

Credential injection is declared for **both** `host.docker.internal` and
`localhost`, the canonical destination observed in the host log. Both exact
API-key domains must be natively approved; the post-launch gate refuses requests
otherwise. The binding summary's `requestedHost` is `localhost`, while
`credentialRouteHosts` distinguishes both declared aliases from saved approval
domains. No DNS, listener, firewall, or real credential is changed.

If the current port still uses `forward-bypass` with both aliases declared and
approved, stop repeating this local/nonstandard-port probe. Establish an
interceptable test destination/host contract before another experiment; do not
broaden network access or disable TLS verification to force success.

Network permission and credential approval are independent. The probe currently
requests only `host.docker.internal:<port>` and `localhost:<port>` in its
sandbox-specific kit runtime network policy, and the endpoint's observed request
confirms this attempt was not denied. Any alternative destination must receive
an explicit narrow network request and native credential binding. Do not add a
global allow, widen to wildcards, or override local/organization denies. LAN
listener exposure, DNS changes, and firewall changes need separate approval.

Local-host routing and credential matching also need empirical verification;
this script does not assume local credential substitution works. Existing
network/org policy and native credential approvals remain effective. Denied
bindings, denied network access, and already-open WebSocket connection reuse
are **not covered** by this first probe.

## Cleanup and leftovers

On ordinary failure, Ctrl-C, or success, the script attempts to remove only its
successfully created sandbox/global secret and stops the local endpoint. It
removes its temporary certificate files. Cleanup failures are reported. A failed
or timed-out mutation may have an uncertain outcome and is **not automatically
retried**; inspect the named test resources before taking further action.

After SIGKILL, power loss, or incomplete cleanup, inspect names only:

```bash
sbx ls --quiet
sbx secret ls --service sbx-pi-credential-probe --quiet
```

Only after confirming they belong to this probe, remove the named resources:

```bash
sbx rm sbx-pi-credential-probe
sbx secret rm sbx-pi-credential-probe
```

Never use `--all`. A native credential-binding approval and Docker build cache
may remain. The script does not rewrite `credentials.yaml`, alter keyring items
directly, or remove image/build cache. Any approval cleanup must preserve other
services and be reviewed separately.
