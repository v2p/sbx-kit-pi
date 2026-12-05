# Pi with OpenAI Codex

Run [Pi](https://github.com/earendil-works/pi) in a Docker Sandbox with Codex
access from your ChatGPT subscription. Uses OpenAI OAuth—not an API key or API
billing.

Codex owns login and refresh on the host. Docker stores and injects the access
token; the guest receives only nonsecret account/expiry metadata. See
[authentication and safety](docs/credential-sync.md) and
[validation status](docs/development.md#credential-validation).

## Get started

On your **Linux host**, you need:

- Docker Sandboxes 0.50.0 or newer (including experimental `sbx env` commands)
- An official Node.js 22.19+ build with native TypeScript support, and npm
- A ChatGPT subscription with Codex access and Codex CLI signed in on the host
- `busctl` and a running Linux Secret Service for Docker's secret store

From this checkout, install the launcher:

```console
npm ci --omit=dev --ignore-scripts
make install
```

Ensure `~/.local/bin` is in your `PATH`. Before enrollment, keep Codex home and
synchronization state outside **every** guest-writable mount; review the
[host safety requirements](docs/credential-sync.md#setup-and-everyday-use).
For approved first setup, enroll once on the host, then launch from your project:

```console
sbx-pi credential-sync --enroll
cd ~/Projects/my-project
sbx-pi
```

The launcher creates `sbxenv.yaml` if needed, then Docker Sandbox creates a sandbox
using the public image in `sbx-kit-pi.yaml`. On later runs, the same command reuses
the configuration and attaches to that project's sandbox automatically.

When launching, approve Docker's `openai-codex` **API-key binding for
`chatgpt.com`** in the native environment plan. OAuth-only approval is not
sufficient. The launcher checks approval before Pi starts; it never grants
permission itself. Enrollment refuses existing unowned secrets and account
changes. Each subsequent launch synchronizes automatically; use
`sbx-pi credential-sync` to update the snapshot without starting Pi.
There is no guest `/login openai-codex` or auth-file import path.

The default model is `gpt-6.1-sol`; use `/model` to change it. If the snapshot
expires during a session, use Codex on the host to refresh, then relaunch Pi.
Keep Codex home and synchronization state outside every guest-writable mount;
see the [host sync contract](docs/credential-sync.md).

Installation is per-user and checkout-backed: keep this checkout, Node.js, and
its dependencies available. No sudo is needed. To try without installing, run
`npm ci --omit=dev --ignore-scripts` and invoke `/path/to/sbx-kit-pi/scripts/run`
from your project. `make uninstall` removes the installed command.

## Everyday use

```console
sbx-pi                  # Save configuration if needed, then create or attach
sbx-pi --kit @node       # Replace and persist the project's mixin selection
sbx-pi --continue       # Continue the latest Pi session
sbx-pi --resume         # Choose a saved Pi session
sbx-pi --help           # Launcher help
sbx-pi -- --help        # Pi help
```

Put launcher options before Pi arguments. The first unrecognized argument starts
Pi passthrough; `--` makes that boundary explicit.

Sessions live on the host in
`~/pi-sessions-backup/<project-name>-<project-path-hash>/`. Each absolute
project configuration directory gets its own default sandbox and session directory.
A literal native YAML `name` overrides the sandbox name; parameterized names
are supported for planning but refused on launch until their existing auth setup
can be checked safely. Its `workspace` may point elsewhere
or use clone mode. Session files may contain source code and secrets; keep them private.

### Recreate or upgrade a sandbox

After updating this checkout, replace an existing sandbox with the image and
configuration selected by the current kit (after its versioned image is published):

```console
sbx-pi --recreate
```

**This deletes sandbox-local changes**, including installed tools and local Pi
state. Your mounted project files and saved sessions survive. The host service
snapshot remains shared; a launch sends fresh account/expiry metadata. The
launcher refuses changed or unverified recorded kit configurations. Existing
guest Codex records are refused and never deleted automatically; preserve
unrelated credentials and user data before explicitly removing only that record
or approving recreation.

For native environments, Docker owns planning, approval, and reconciliation.
Workspace, kit, port, credential-routing, and resource changes require recreation;
environment/session changes follow `sbx env` behavior. Changes to the Pi kit or
supplemental allowed hosts also require recreation. Updating the secret snapshot
or granting a missing binding approval does **not** require recreation.
Run `sbx-pi plan-show` to inspect the native plan. The launcher does not check
for new kit releases.

## Configure the sandbox

Use Docker's native [sandbox environment file](https://docs.docker.com/ai/sandboxes/configuration/environment-files/)
for everything it supports: kits, workspaces, read-only mounts, environment
variables, ports, resources, credentials, MCP, and host lifecycle commands.
`sbx env` is experimental. The launcher uses `run --detach` and `exec` with
environment arguments. This kit uses Docker's v3 workload manifest; add only
schema-v3 mixins. V2 kits cannot be combined with it.

To create a minimal **`sbxenv.yaml`** without launching Docker or Pi:

```console
sbx-pi sbxenv-create
```

This writes in the current directory, with an empty mixin list and a `2g` memory
limit. It does not search parent directories or load existing configuration, and
refuses to overwrite any existing file. It takes no arguments; edit the YAML
before launching if you need other settings.

Alternatively, create or update configuration and launch in one step:

```console
sbx-pi --kit docker.io/acme/node-kit:1.2.0 --kit ./sandbox-kits/project-tools
```

This saves kit selections in **`sbxenv.yaml`**, then launches. For example, with optional
mounts, ports, and resources added manually:

```yaml
schemaVersion: "1"
agent: sbx-kit-pi
workspace: .
kits:
  - docker.io/acme/node-kit:1.2.0
  - ./sandbox-kits/project-tools
additionalWorkspaces:
  - path: ../reference-docs
    readOnly: true
ports:
  - sandbox: 3000
    host: 8080
sandboxOptions:
  cpus: 2
  memory: 4g
```

A plain launch creates a file with `workspace: .`, an empty mixin list, and
`sandboxOptions.memory: 2g`. CPU allocation uses Docker's default. Edit
`sandboxOptions` to override resource limits, as in the example above. Existing
files are not given new resource defaults, including during recreation.
`--kit` replaces the saved list with the references supplied on that invocation;
`--no-kits` saves an empty list. Without either option, the list is left unchanged.
Edits preserve unrelated YAML fields and comments. Global host RPC policy is never
copied into project configuration. Local kit paths must remain inside the project
for a portable generated file.

For an existing sandbox, changed CLI kit selections are saved but launch stops
with an instruction to run `sbx-pi --recreate`. This deletes sandbox-local changes;
nothing is recreated automatically. You can also save and apply in one invocation
with `sbx-pi --recreate --kit ...`. With multiple `--env` layers, edit kits in YAML
instead of using CLI kit options. The `acme` references are placeholders; choose
real reviewed kits. A local example is in
[`examples/mixins/project-bootstrap/`](examples/mixins/project-bootstrap/).

**Kits and lifecycle commands execute code, including on the host.** Review them,
pin versions/commits, and inspect the approval plan. Docker's source restrictions,
credential approvals, and organization policies remain in force.

Launches walk upward to the nearest directory containing `sbxenv.yaml` or
`sbx-pi.toml`, loading both when present. Docker resolves paths and merges YAML;
the launcher does not flatten YAML into CLI flags. It adds a stable, private YAML
layer outside the workspace containing its Pi kit, persistent session mount,
and required credential-binding request.
Only missing `agent` and `name` values receive launcher defaults. Omitting
`workspace` retains Docker's mountless behavior.
The agent must match this checkout's directory name (`sbx-kit-pi` by default);
v3 workload identity comes from its reference, not a manifest `name`. Generated
configuration uses that name automatically. Use `sbx env` directly for other agents.
Environment files still use `schemaVersion: "1"`; only kit manifests use v3.

| Option                 | Effect                                                                 |
| ---------------------- | ---------------------------------------------------------------------- |
| `--env PATH`           | Select native YAML or its directory; repeat for ordered layers.        |
| `--env-arg NAME=VALUE` | Forward a declared environment argument to Docker.                     |
| `--env-args-file PATH` | Forward an argument file; repeat as needed.                            |
| `--config PATH`        | Select Pi TOML and its sibling `sbxenv.yaml`.                          |
| `--allow-host HOST`    | Replace supplemental allowed hosts; repeat for multiple hosts.         |

`--env` and `--config` cannot be combined.
With explicit YAML layers, Pi TOML is loaded beside the first layer. As with native
`sbx env` using explicit paths, `~/.sbxenv.yaml` is not implicitly loaded.
YAML argument expressions are resolved by Docker, not by the launcher.

### Pi-only and missing native settings

Optional **`sbx-pi.toml`** holds settings not covered by `sbx env`:

```toml
schema_version = 1

[network]
allow = ["registry.npmjs.org", "api.github.com"]
```

Docker currently has no direct environment-file allowed-hosts field. The launcher
turns this list into a permission-only mixin for this sandbox; it never adds global
policy rules. Explicit denies and organization policy still take precedence.
Changing this list requires `--recreate`. An empty list removes supplemental
permissions on recreation, not the base Pi kit's required hosts.

### Global configuration

Optional defaults live at `~/.config/sbx-pi/global.toml` (or
`$XDG_CONFIG_HOME/sbx-pi/global.toml`). Keep this file outside sandbox-writable
mounts:

```toml
schema_version = 1

[kit_aliases]
node = "docker.io/acme/node-kit:1.2.0"
```

You can create aliases from the CLI:

```console
sbx-pi alias-set node docker.io/acme/node-kit:1.2.0
sbx-pi alias-set node docker.io/acme/node-kit:1.3.0 --replace
sbx-pi --kit @node
```

Aliases do not inject default kits. `--kit` expands them into concrete YAML references
for sharing; native YAML does not interpret `@aliases`. Alias writes preserve
settings but reformat TOML and remove comments.
See [configuration details](docs/configuration.md) for path and write behavior.

### Sandbox-to-host requests

Sandbox-to-host requests use a versioned, allowlisted JSON-RPC file queue. The bridge
also records domains submitted through Pi's `host_network_request` tool and
metadata about observed Pi `read` calls in a private host-side log. Network
requests do **not** grant access; read telemetry is **not** a tamper-proof or
system-wide security audit. No file contents are logged and no port is opened.

Set persistent host permissions in global TOML (not project TOML):

```toml
[host_rpc]
allow = ["notification.send", "network.request", "file.access"]
```

An empty array disables the bridge. Override global defaults for one launch
using host-only environment settings (for example, `off` for untrusted sources):

```console
SBX_PI_HOST_RPC_ALLOW=notification.send,network.request sbx-pi
SBX_PI_HOST_RPC_ALLOW=off sbx-pi
```

By default, the three reporting methods are allowed; `git.commit` is opt-in.
Desktop notifications require `notification.send` and host `notify-send`
(`libnotify-bin` or `libnotify` on most distributions). They arrive when an agent
job has fully settled, including retries and queued work; failures never
interrupt Pi. To disable only notifications, omit `notification.send`:

```console
SBX_PI_HOST_RPC_ALLOW=network.request,file.access sbx-pi
```

Consumers can attach ordered handler scripts through host-owned global config:

```toml
[host_rpc.handlers]
"network.request" = [["default"], ["python3", "/home/me/rpc/review.py"]]
```

Each method has a standalone reference handler, used by default. Commands receive
validated reports as JSON on stdin and return a status as JSON on stdout.
See [Host RPC](docs/host-rpc.md#attaching-consumer-handlers) for handler configuration,
the protocol, log location, review commands, and limitations.

### Host Git commits

Pi can request commits using your **host Git identity and signing configuration**.
You review the staged snapshot in a native GTK window with a colored, read-only
diff. Text is selectable and copyable; committing requires both checking the
approval box and clicking **Commit**.

![Native host Git review showing red deletions, green additions, and an unchecked approval box with Commit disabled](docs/images/host-git-commit-review.png)

*The actual review widget displaying this project's uncommitted README diff as a
preview; no files were staged and no commit was created for the screenshot.*

To enable this optional capability on your **Linux host**:

1. Install Git, Python, PyGObject and GTK 4. On Debian/Ubuntu:

   ```console
   sudo apt install git python3 python3-gi gir1.2-gtk-4.0
   ```

2. Add `git.commit` to your host-owned global TOML allowlist:

   ```toml
   [host_rpc]
   allow = ["notification.send", "network.request", "file.access", "git.commit"]
   ```

3. From a trusted repository root in your desktop terminal, test readiness:

   ```console
   sbx-pi test-rpc git-commit
   ```

   This opens a **dry-run** review with a **Test** button and exercises Git
   identity and configured signing using a disposable commit object outside the
   repository. It does not change HEAD, branches, the real index or working files.
   If signing is disabled, it reports that signing/pinentry was **not tested**.
   This tests the reference host handler, not the live sandbox queue; custom
   commit handlers are rejected.

4. Launch or relaunch `sbx-pi` from that desktop session. Ask Pi to stage only the
   intended changes and request a host commit using `host_git_commit`. The host
   HEAD and staged tree must match the request; clone mode does not synchronize
   its separate index to the host.

If `commit.gpgSign` is enabled, your normal host signer runs after approval; GPG
may show its desktop passphrase dialog. **Never enter a signing passphrase in
Pi.** Signing is not forced when disabled in Git configuration. The handler does
not stage, amend or push, and Git hooks are disabled. Only enable it for trusted
repositories and Git configuration.

Cancel, Escape, closing the review or its two-minute expiry declines approval.
After any error, timeout or tool cancellation, inspect host Git state before
requesting another commit; do not retry automatically.

Host policy/handler changes need a launcher relaunch. If the running sandbox
image lacks the tool, publish/deploy the updated image and
[recreate the sandbox](#recreate-or-upgrade-a-sandbox), preserving sandbox-local
data first. See [Host Git commits](docs/host-rpc.md#host-git-commits) for snapshot
checks, troubleshooting, deadlines and cancellation details.

### Share the host commit skill

[`skills/host-git-commit/`](skills/host-git-commit/SKILL.md) is a self-contained
Agent Skill. The image loads it automatically; invoke it explicitly with:

```text
/skill:host-git-commit commit the intended changes
```

To share it independently, copy the whole directory into `~/.pi/agent/skills/`
(or another agent's Agent Skills directory). For a one-session Pi trial from a
checkout, without changing settings:

```console
pi --skill ./skills/host-git-commit
```

The skill supplies the safe staging, snapshot, approval and recovery procedure;
it does **not** install the RPC tool, start a listener or grant host permission.
It requires the [host commit setup](docs/host-rpc.md#host-git-commits) above.

### Diagnose the launcher and preview Docker changes

| Command | What it does | Value beyond Docker or Pi |
| --- | --- | --- |
| `sbx-pi config-show` | Prints launcher diagnostics as JSON: selected config files, missing YAML, sandbox name, session directory, private adapter path, Pi kit, supplemental hosts, and host RPC policy/handlers. | Explains **which project/configuration the launcher selected and what it adds**. Docker and Pi do not know these launcher-specific paths or host RPC policy. No Docker calls, file writes, or handler execution. |
| `sbx-pi plan-show` | Prints sandbox/session identity and ordered YAML layer paths to stderr, then runs `sbx env plan`; Docker's stdout and exit status are preserved. | Previews **the same private Pi/session/network adapter used for launch**, which plain `sbx env plan sbxenv.yaml` would miss. Nothing is approved or applied, and Pi is not started. |
| `sbx ls` | Docker's native sandbox listing. | Use Docker directly for runtime status; the launcher does not maintain a second status model. Use `config-show` to find the selected sandbox name. |

For example:

```console
sbx-pi config-show
sbx-pi plan-show
sbx-pi plan-show --env ./sbxenv.yaml --env ./personal.yaml
sbx ls
```

`config-show` is **not** Docker's merged environment, actual resource limits, live
sandbox status, or Pi settings. `projectDirectory` is the configuration directory,
not necessarily the native workspace. `sandboxName: null` means Docker must resolve
an environment expression. `overlayFile` is the adapter's intended path, not proof
it already exists. Missing default YAML is reported without creating it; use
`sbx-pi sbxenv-create` to create a file in the current directory.

Both launcher commands accept configuration-selection options but reject kit edits
and launch-only options. `plan-show` requires existing YAML and may refresh only
private adapter/network-kit files outside the workspace; it does not create session
directories or run lifecycle/RPC handlers. The plan shows changes, not a full
configuration dump: unchanged settings can be omitted. Resource, workspace, kit,
port, and credential-routing changes need recreation to take effect; secret
snapshot updates and missing binding approvals do not. Docker's plan does not
detect all changes inside local kits or mutable references; recreate explicitly
when those change. See [configuration details](docs/configuration.md#launcher-diagnostics-and-docker-plans).

Copyable TOML examples are in [`examples/config/`](examples/config/).

## Optional Zsh completion

Generate an autoload file manually on the host:

```zsh
mkdir -p ~/.zfunc
sbx-pi completion zsh > ~/.zfunc/_sbx-pi
```

Add to `~/.zshrc`, **before** your framework initializes completion:

```zsh
fpath=(~/.zfunc $fpath)
```

Without a framework, add `autoload -Uz compinit` and `compinit` after that line.
Restart your shell; if you use a cached completion dump, remove `~/.zcompdump`
(or your framework's configured dump) so `compinit` discovers the new file.
If you customized the installed command name, use it in both the generator call
and filename: `my-pi completion zsh > ~/.zfunc/_my-pi`.

The generator only prints to stdout; it does not install files or change shell
configuration. Regenerate the file after updating the launcher. Completion suggests
launcher commands and flags with short descriptions, plus aliases and paths;
it stops at Pi arguments. It makes no Docker
or network calls and writes no state. Bash completion is not provided.

To disable it, delete the generated file and refresh the completion dump before
restarting.

## Security and sign out

The kit sends the real access token only to Docker's host secret store; it never
mounts Codex's auth file or passes access/refresh tokens to the guest. Pi builds
a nonsecret JWT-shaped placeholder carrying account ID and finite expiry, and
Docker substitutes the bearer on approved outbound requests. Pi may label this
adapter `api_key` locally; the provider and ChatGPT subscription endpoint are
unchanged. An authorized or compromised sandbox can still make API requests.

Network access is restricted by `sbx-kit-pi.yaml`. Pi's update check is disabled,
and Pi does not report install telemetry. The kit does not write Pi user settings.

Guest `/logout` is not revocation. After stopping affected consumers, explicitly
remove the shared global secret with host `sbx secret rm openai-codex` if intended;
this affects every consumer. A binding approval is separate from the stored
secret. Rotation/removal on established WebSockets is not yet verified. Retire
this service's host bookkeeping deliberately before re-enrollment; see the
[uncertain-write rules](docs/credential-sync.md#state-and-uncertain-writes).

## More details

- [Codex authentication](docs/credential-sync.md): enrollment, approval, expiry, sign out, and uncertain writes
- [Runtime behavior](docs/runtime.md): token usage, notifications, instruction preprocessing, and persistence
- [Configuration details](docs/configuration.md): aliases and applied state
- [Host RPC](docs/host-rpc.md): permissions, Git review/signing, handlers, and audit logs
- [Development](docs/development.md): checks, image builds, and releases
