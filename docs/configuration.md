# Configuration details

See the [README](../README.md) for examples. Sandbox settings belong in
`sbxenv.yaml`; `sbx-pi.toml` supplies only Pi launcher preferences and capabilities
missing from Docker's environment schema. Configuration never writes Pi settings
or changes Docker's global allowed sources or network policy.

## Native environments

Discovery stops at the nearest ancestor containing either configuration file;
both files in that directory are loaded. `--env PATH` selects native YAML files
in merge order, or a directory's `sbxenv.yaml`. Pi TOML is loaded beside the first
file. `--config PATH` selects TOML and its sibling YAML.
`--env` and `--config` are mutually exclusive.

`sbx-pi sbxenv-create` writes a minimal `sbxenv.yaml` in the current directory
without invoking Git, Docker or Pi, loading global/project configuration, or
searching parent directories. It accepts no arguments and refuses existing files,
directories, symlinks, or a held configuration lock. Edit the YAML before launching
to customize it.

Every launch uses native YAML. If discovery finds no configuration, launch creates
`sbxenv.yaml` in the current directory. If only Pi TOML exists, launch creates YAML
beside it. Explicit `--env` files must already exist. Generated files select
`workspace: .`, the Pi agent, an empty mixin list unless `--kit` is supplied,
and `sandboxOptions.memory: 2g`. CPU allocation uses Docker's default. These
resource defaults apply only when generating a new file; existing files and
explicit resource settings are preserved, including during recreation. Edit
`sandboxOptions` in YAML to choose different limits.
`config-show` never writes files or calls Docker. `plan-show` never creates project
files or sandbox resources, but can refresh the private launcher adapter and network
kit; planning requires existing YAML. See [diagnostics and plans](#launcher-diagnostics-and-docker-plans).

The first YAML file's directory is the project configuration directory, used for
session persistence and the default sandbox name. It need not be the mounted
workspace: Docker owns `workspace`, clone mode, additional mounts, and their
path resolution. Existing YAML names are honored, including expressions resolved
by Docker. Parameterized agent selection is not supported: this launcher requires
the checkout directory's name (`sbx-kit-pi` by default), or an omitted agent,
which it supplies. The private layer includes this checkout as the v3 workload;
all additional kits must be v3 mixins. Environment files remain schema v1.

The launcher appends a stable private YAML layer under
`$XDG_STATE_HOME/sbx-pi/sandboxes/` (default `~/.local/state/sbx-pi/sandboxes/`).
This supplies the installed checkout's Pi kit and session mount, plus default
agent and name values only when missing. Omitting `workspace` keeps native
mountless behavior. Native lists concatenate; user YAML is not copied or flattened.
On launch, only explicit `--kit`/`--no-kits` options rewrite the project's kit list; other
settings and comments are preserved. Do not repeat the launcher's
Pi kit or its session mount in your project YAML.

Native files should remain outside writable workspace trees, following Docker's
[environment-file guidance](https://docs.docker.com/ai/sandboxes/configuration/environment-files/).
The private adapter is always outside the mounted project. Because the launcher
passes explicit file paths, Docker's implicit `~/.sbxenv.yaml` defaults are not
loaded; this matches native explicit-path behavior. Use ordered `--env` layers
for shared settings.

`--env-arg` and `--env-args-file` are forwarded to every native operation. Docker
owns argument expansion, deep merging, validation, resource reconciliation, and
approval. The launcher never supplies `--force` for planning or provisioning.
`sbx-pi plan-show` uses `sbx env plan`; `--recreate` removes resources with
`sbx env rm --force`, then runs the current environment. Forced removal is requested only by `--recreate`.

Launch uses `sbx env run --detach` to complete provisioning before `sbx env exec`
starts the kit's entrypoint with Pi arguments and process-scoped metadata.
An interactive terminal is allocated when stdin/stdout are terminals.
Launch requires a literal native sandbox name so existing authentication can be
checked before synchronizing. Parameterized names remain supported in plans.
The entrypoint receives only nonsecret account/expiry process metadata; no auth
file or private synchronization state is mounted.

The private adapter declares `bindings.openai-codex.apiKey.domains: [chatgpt.com]`
so Docker includes that request in its native environment approval plan, even
though startup is detached. This is a request, not automatic permission: the
launcher never edits host `credentials.yaml` or forces approval. The bearer is a
Codex OAuth access token, but the kit uses Docker's **API-key mechanism** for
injection; an `oauth` approval alone is insufficient.

After native startup, a read-only check verifies the host's required API-key
binding before Pi runs. Missing, wrong-domain, OAuth-only or unreadable approvals
stop launch with a clear error. A detached sandbox being created is not proof
that Docker granted its credential request. Existing sandboxes may not
re-provision bindings; explicitly review/approve the binding on the host, then
relaunch. Do not re-enroll or recreate merely to repair approval. Existing OAuth
and unrelated approvals are left to Docker to preserve. Native environment
removal does not prune global bindings unless explicitly requested; the launcher
never passes `--prune-bindings`.

## Explicit host credential synchronization

`sbx-pi credential-sync [--enroll]` runs host synchronization without starting Pi
or loading project configuration/RPC. Ordinary launches call the same code after
explicit first enrollment. Only the access token reaches Docker's secret store;
successful stdout is nonsecret account/expiry JSON. No project, sandbox scope or
manual token arguments are accepted. `--enroll` does not adopt an unowned secret
or authorize account switching. See the [remaining host gates](credential-sync.md)
before real use; owner-reported session smoke tests do not cover the full lifecycle.
Help, completion, config and planning never read credentials or synchronize.

## Launcher diagnostics and Docker plans

These commands answer different questions; neither starts Pi:

| Command | Question answered | Value beyond standard commands |
| --- | --- | --- |
| `sbx-pi config-show` | Which configuration did the launcher select, where are sessions stored, and which host permissions/handlers will it use? | Resolves the launcher's discovery, private paths, supplemental network settings and host RPC policy, which Docker and Pi do not manage. |
| `sbx-pi plan-show` | What would Docker change for this launch configuration? | Calls native `sbx env plan` with **all** selected layers, including the launcher's private Pi/session/network adapter. Planning only the project YAML would omit that adapter. |
| `sbx ls` | What sandboxes exist and what is their runtime status? | Native Docker status; no launcher-specific status tracking or drift claim. |

### `config-show`: launcher diagnostics, not effective sandbox settings

Outputs JSON without invoking Docker, running host handlers, or writing any files.
It works before the first launch. The report includes:

- `projectDirectory`: the directory used for configuration discovery, default
  sandbox identity and session persistence, **not** Docker's resolved workspace.
- `projectFile` and `globalFile`: loaded Pi TOML files, or `null` if absent.
- `environmentFiles`: user YAML paths in merge order. `missingEnvironmentFiles`
  identifies the default YAML that a launch would create. Explicit `--env` paths
  must exist. `sbx-pi sbxenv-create` creates YAML in the current directory without launching.
- `sandboxName`: the literal selected/default sandbox name, or `null` when Docker
  must expand an expression. This is not evidence that a sandbox exists.
- `sessionDirectory`: the host-backed directory passed to Pi and mounted by the adapter.
- `overlayFile`: the path where launch or planning writes the private adapter.
  Reporting it does not create the file or verify existing adapter contents.
- `baseKitDirectory` and `baseKitVersion`: the launcher's Pi kit checkout and version.
- `nativeArguments`: forwarded environment arguments and argument-file paths;
  values/file contents are not expanded by this command.
- `networkAllow`: supplemental allowed hosts only, **not** the complete effective
  Docker allowlist or evidence that network access is approved.
- `hostRpcAllow`, `hostRpcHandlers`, and `hostRpcHandlerCwd`: selected RPC permission
  policy, configured command chains (including disabled methods), and their host
  working directory. Commands are not executed and readiness is not tested.
- `hostRpcPolicySource`: `SBX_PI_HOST_RPC_ALLOW`, the global TOML path, or
  `built-in defaults`, identifying where the permission selection came from.

The report omits internal fingerprints and bookkeeping. It does not merge native
YAML, resolve environment expressions, expose actual memory/CPU limits, query live
sandbox status, or inspect Pi settings. Use Docker for its configuration/state
and Pi for agent settings. Environment arguments and handler command arguments
can be sensitive; review the report before sharing it.

### `plan-show`: native Docker preview with launcher additions

Requires existing YAML. Prints the sandbox name (or notes that Docker must resolve
it), session directory and ordered YAML layers to **stderr**. Then delegates to
`sbx env plan` with those exact layers and forwarded environment arguments. Docker's
**stdout and exit status** pass through unchanged, so output can be redirected
without mixing in the launcher context.

The final YAML layer adds the Pi kit, host-backed session mount, default identity
when omitted, and optional supplemental network-policy kit. It is generated using
the same code and paths as launch. To reproduce the plan with native `sbx`, pass
all printed YAML paths in order and the same environment arguments.

Planning can create/refresh private adapter and network-kit files outside the
workspace. It never creates project YAML or session directories, applies or
approves a Docker plan, executes lifecycle/RPC handlers, synchronizes credentials,
or starts Pi. It rejects `--recreate`, Pi arguments and kit edits;
`config-show` also rejects launch-only options and kit edits.

Docker's plan is a **change preview**, not a complete effective-config dump or
runtime monitor; unchanged/approved entries can be omitted. Workspace, kit, port,
credential-routing and resource changes take effect on recreation. Secret-value
updates apply to new requests without recreation; Local kit contents and
mutable references may change without a detectable plan difference. See Docker's
[plan semantics](https://docs.docker.com/ai/sandboxes/configuration/environment-files/#review-an-environment-plan).

## Supplemental network permissions

Project TOML accepts:

```toml
schema_version = 1

[network]
allow = ["api.github.com", "registry.npmjs.org"]
```

`--allow-host HOST` replaces the TOML list for that launch; repeat for several
hosts. With an existing literal-name sandbox, explicit overrides require
`--recreate`. These references become a generated schema-v3 network-policy
mixin, granting the listed hosts during both installation and runtime, scoped
to the sandbox rather than global policy. Docker still enforces
deny rules and organization governance. Removing a host requires recreation;
removing the list does not remove the base kit's Codex host or permissions from
other kits. Launch refuses changed or unverified recorded Pi-kit/network settings
until explicit recreation; it does not silently attach to an old auth path.

Only project TOML can declare supplemental network permissions; personal config
cannot silently inject them. Unknown TOML settings, invalid values,
and unsupported TOML versions fail before Docker is invoked.

## Host RPC permissions and handlers

Global `global.toml` accepts `[host_rpc]` with an optional `allow` array of built-in
method names and a `[host_rpc.handlers]` table of per-method command chains. An
empty array disables the bridge. `SBX_PI_HOST_RPC_ALLOW` is a host-only,
comma-separated per-launch override; `off` or an empty value disables
the bridge. With neither setting, the three reporting methods are permitted;
`git.commit` is disabled and requires explicit host opt-in.
Project TOML rejects `host_rpc` and cannot grant host RPC capabilities.
Keep global configuration and handler code outside sandbox-writable mounts.
Each method defaults to its standalone reference script. Custom chains replace
that method's default; include `["default"]` to retain the reference behavior:

```toml
[host_rpc.handlers]
"network.request" = [["default"], ["python3", "/home/me/rpc/review.py"]]
```

Handlers receive validated calls as JSON on stdin and return a status as JSON on
stdout. Handler configuration does not grant method permissions. Notifications
require `notification.send` in the allowlist; chains using its reference handler
also require host `notify-send` availability. Omitting that method does not
disable telemetry. The reference `git.commit` handler requires host `git`,
`python3`, PyGObject and GTK 4 for per-commit desktop approval with a colored,
read-only, selectable diff. Missing these dependencies while the reference commit
handler is enabled fails launcher startup; they are not needed with `git.commit`
disabled. Commit handlers require exactly one command, not a chain of actions.
The reference handler honors host Git signing configuration; GPG can use graphical
pinentry after approval. Only enable it for trusted repositories/configuration.

Run `sbx-pi test-rpc git-commit` from a trusted repository root in a host desktop
terminal to test permission, review and configured signing without creating a
repository commit. It loads only global host RPC configuration, not project TOML
or environment YAML; it does not start Docker/Pi or contact the live queue.
`SBX_PI_HOST_RPC_ALLOW` still overrides the global allowlist for this command.
See [Host Git commits](host-rpc.md#host-git-commits) before enabling it.

Handler/policy changes require relaunching, not recreation. Bundled Pi extension
or protocol changes require an updated image and sandbox recreation; save
sandbox-local data first.
See [Host RPC](host-rpc.md#attaching-consumer-handlers) for the command contract,
path resolution, limits, and examples, and the rest of that document for log
retention, protocol details, and auditing limitations.

## Aliases and saved kit selections

`sbx-pi alias-set NAME KIT [--replace]` writes personal configuration at
`$XDG_CONFIG_HOME/sbx-pi/global.toml` (default `~/.config/sbx-pi/global.toml`).
Names contain letters, digits, underscores, or hyphens, without `@`. Existing
names require `--replace`; aliases cannot reference aliases. CLI local paths are
stored as absolute paths; relative alias paths in hand-written TOML resolve from
the personal configuration directory. No default kits are injected.

Writes are atomic, private, locked against concurrent writes, and refuse symlinked
personal files. TOML comments and formatting are not retained. Alias commands do
not invoke Docker or modify project files.

On launch, repeated `--kit KIT` options replace the saved YAML `kits` list;
`--no-kits` saves an empty list. Omitting both leaves existing selections untouched.
CLI paths resolve from the invocation directory and are saved relative to the
configuration directory. Aliases expand into concrete references; external local
paths are rejected for portability. Remote references are preserved. YAML itself
does not interpret aliases. TOML does not accept a `kits` setting.

With a single explicit `--env`, that file receives the edit. With multiple layers,
CLI kit edits are rejected rather than guessing which list to replace; edit YAML
manually. Updates refuse symlinks and non-regular files, use a writer lock and
atomic replacement, and retain file permissions and unrelated YAML settings.
Invalid references or launcher settings fail before writing; Docker validates
native sandbox settings during planning and provisioning.

If CLI kit selections change and the sandbox already exists, the new list is
saved but launch stops with a recreation instruction. Parameterized names also
require explicit `--recreate` when CLI kit selections change, since the launcher
cannot safely check existence. `--recreate --kit ...` saves and applies together.
Recreation always requires that explicit flag and deletes sandbox-local changes.
Manually edited YAML is reconciled by Docker; inspect `sbx-pi plan-show` before applying.

The generated file expects `sbx-pi` to add its Pi kit; to use `sbx env` directly,
include this checkout as a kit and configure session persistence yourself.

## Custom command name

```console
make install PREFIX="$HOME/.local" COMMAND=pi-sandbox
```

The launcher resolves its symlink to this checkout while discovering configuration
from the current project. Uninstall with the same overrides.
