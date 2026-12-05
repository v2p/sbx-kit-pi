# Runtime behavior

## Pi installation

The image installs the locked production dependencies from `runtime/` under
`/opt/sbx-kit-pi/runtime/`. The `pi` command uses the modular `dist/cli.js` entrypoint.

## Node proxy warning

The launcher and sandbox Bash environment suppress only Node's `UNDICI-EHPA`
startup notice (`EnvHttpProxyAgent is experimental`). Docker's proxy routing
remains enabled, existing `NODE_OPTIONS` are preserved, and other warnings remain
visible. The sandbox setting applies to Pi and Node commands launched through
Bash, including agent tool calls. Image changes use the standard
[recreation workflow](../README.md#recreate-or-upgrade-a-sandbox).

## Token usage

After every LLM turn, Pi prints a compact interactive usage line:

```text
tokens · prompt 38,247 (new 2,100, cached 36,147) · output 1,402 (reasoning 920) · total 39,649
```

Prompt usage distinguishes new tokens from cache reads and, when reported,
cache writes. Reasoning is a subset of output. These lines complement the
cumulative token/context totals in Pi's footer and are not included in model
context or persisted sessions.

## Desktop notifications

The bundled `host-rpc.ts` extension queues a `notification.send` JSON-RPC call
in the mounted session directory. `scripts/run` starts a host listener that
validates and dispatches explicitly allowed methods, then writes a correlated
response. The notification handler calls host `notify-send` without a shell.
No network port is opened, and queues exist only while the listener is active.

The title contains the project name; the body contains the sandbox name and,
when set with `/name`, the Pi session name. Runtime context supplies project,
sandbox, and session directory information without private Pi arguments.

## Host RPC tools and telemetry

The same bundled extension provides `host_network_request`, which records a
concrete domain/reason without granting access, and `host_git_commit`, which asks
the host to review and commit an already-staged snapshot. The commit method is
**disabled by default**: it requires host `git.commit` permission, matching HEAD
and staged tree, and explicit desktop approval in the reference GTK handler.
The tool's presence does not imply host permission or dependency readiness.

Host commits use the host's Git identity/signing configuration; no passphrase is
sent through Pi. The handler does not stage or push. The tool waits up to 185
seconds, but cancellation only stops waiting: it does not retract an enqueued
request. Inspect host Git state after errors/timeouts and never automatically
retry. Review/signing shares the sequential queue with reports, so it can delay
notifications and network responses.

The extension also queues metadata about observed Pi read attempts/results, not
file contents. Notifications and read telemetry are automatic extension events,
not tools the agent must call. See [Host RPC](host-rpc.md) for setup, the readiness
test, wire format, deadlines and security/telemetry limitations. Host listener
and handler changes require relaunching; bundled extension/protocol changes
require an updated image and sandbox recreation, which deletes sandbox-local data.

## Docker Sandbox instruction preprocessing

The image bundles extensions under `/opt/sbx-kit-pi/extensions/` and loads them
at startup. The instruction processor handles Docker Sandbox-generated ancestor
`AGENTS.md` files during `session_start`. When the source hash changes, it makes
an isolated, in-process request through the active session's model registry to
classify every source line, reusing the selected model and configured provider
authentication:

- **Always:** required sandbox reasoning or prevention of high-impact/recurrent mistakes.
- **On demand:** operational guidance moved verbatim, by line range, to an Agent Skill.
- **Drop:** generic guidance or repository-discoverable facts.

The request contains only the classification prompt, numbered source, and a
structured submission schema—not conversation history, context files, skills,
or normal tools. No agent tools execute, and classification is not added to the
conversation. Provider continuation state is kept separate from the main session.
Missing, multiple, truncated, overlapping, out-of-range, or invalid submissions
are rejected before anything is written.

Generated skills live in the project session directory's `skills/` folder and
are exposed during startup through `resources_discover`. Original/processed
SHA-256 hashes, the private source backup, and validated classification live at:

```text
<AGENTS-directory>/.sbx-kit-pi/agents/<AGENTS-path-hash>/
```

When the file matches the processed hash, no model call is made; missing skills
are regenerated from cache. Changed source is classified again. Without a selected,
authenticated model, processing waits and retries on model selection or before
the next agent run. Authentication, model, or validation failures are reported
and leave the current file unchanged. Cancellation or session shutdown aborts the
request without applying its result; edits made while classification is running
are not overwritten.

To pick up extension changes, deploy a rebuilt image and approve recreation after
saving sandbox-local data. Missing Codex auth needs host synchronization and a
relaunch, not a guest OAuth login.

## Persistence and host-owned credentials

The launcher mounts a workspace-specific host session directory and passes it
to Pi with `--session-dir`:

```text
~/pi-sessions-backup/<project-name>-<workspace-path-hash>/
```

The workspace-path hash avoids collisions and is also part of the sandbox name:
`pi-openai-codex-<project>-<workspace-path-hash>`. Other Pi state stays in the
sandbox under `~/.pi/agent/`. Additional mounts are fixed at sandbox creation;
recreate an existing sandbox to change them.

The host launcher reads Codex's current access-token snapshot and updates one
global Docker service using stdin. Only account ID and finite expiration are
passed to the entrypoint as `SBX_PI_CODEX_METADATA` process metadata; no auth file
or private synchronization directory is mounted. Before starting Pi, the wrapper
checks the selected agent directory (using Pi's own `--agent-dir` parser) and
refuses an existing Codex record without refreshing, deleting or replacing it.
Unrelated credentials and settings are preserved.

The bundled `codex-auth.ts` registers a narrow bearer adapter before startup model
selection. Pi's built-in Codex implementation decodes the account claim from an
unsigned nonsecret placeholder, then makes normal SSE/WebSocket requests. Docker
replaces the bearer outside the guest. The resolver rechecks expiry on each
request; neither Pi nor the kit refreshes it. Codex alone owns host login/refresh.
To pick up a refreshed host snapshot and metadata, relaunch via `sbx-pi`.

See [Codex authentication](credential-sync.md) for enrollment, Docker approval,
global account consistency, uncertain writes and sign out. Published-image and
owner-reported live smoke results are recorded separately from fixture tests in
[development validation](development.md#credential-validation); full lifecycle
and denial validation remains.
