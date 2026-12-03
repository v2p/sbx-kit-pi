#!/usr/bin/env node
// Host-only access-token synchronization. Never packaged in the sandbox image.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { checkHostServiceKeyring } from "./credential-keyring-check.mts";
import { codexCredentialMetadata, codexService } from "./codex-credential-metadata.mts";
import { hasErrorCode, isObject } from "./runtime-validation.mts";

class CredentialSyncError extends Error {}

const usage = `Usage: sbx-pi credential-sync [--enroll]
       ./scripts/credential-sync [--enroll]

Host-only, Linux Secret Service required. Reads Codex's current access token;
never logs in, refreshes, copies the auth file, or starts a sandbox.
--enroll explicitly authorizes initial storage in the global openai-codex service.
Existing unowned secrets and account changes are refused, not adopted/overwritten.
Subsequent calls update only this command's enrolled account using stdin.

Keep Codex's auth directory and XDG_STATE_HOME outside ALL sandbox-writable mounts.
Host-only state: $XDG_STATE_HOME/sbx-pi/credentials/openai-codex (default ~/.local/state).
metadata.json contains only schema version, account ID and finite expiration.
This checkpoint is not yet connected to Pi launch; the old import is unchanged.
Inspect uncertain outcomes manually; never automatically remove locks or retry.
`;

function fail(message: string): never {
  throw new CredentialSyncError(message);
}

function safeMessage(error: unknown): string {
  return error instanceof CredentialSyncError
    ? error.message
    : "Host credential synchronization failed; private error details withheld";
}

// Deliberately exclude ambient provider credentials, Node preloads and debugging.
// Local sbx/busctl need the user's home, configuration and desktop D-Bus session.
function commandEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
    "DISPLAY",
    "WAYLAND_DISPLAY",
  ]) {
    if (process.env[name] !== undefined) {
      env[name] = process.env[name];
    }
  }
  return env;
}

export async function credentialCommand(
  executable: string,
  args: string[],
  options: { input?: string; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<{ stdout: string; stderr: string }> {
  if (options.signal?.aborted) {
    fail("Credential synchronization interrupted");
  }
  return await new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      env: commandEnvironment(),
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let size = 0;
    let failure: CredentialSyncError | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const kill = (signal: NodeJS.Signals) => {
      if (child.pid) {
        try {
          process.kill(-child.pid, signal);
        } catch {
          /* Already exited. */
        }
      }
    };
    const stop = (message: string) => {
      failure ??= new CredentialSyncError(message);
      kill("SIGTERM");
      killTimer ??= setTimeout(() => kill("SIGKILL"), 1_000);
    };
    const abort = () => stop("Credential synchronization interrupted");
    const timer = setTimeout(
      () => stop("Host credential command timed out"),
      options.timeoutMs ?? 30_000,
    );
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) {
      abort();
    }
    for (const [stream, output] of [
      [child.stdout, "stdout"],
      [child.stderr, "stderr"],
    ] as const) {
      stream.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 131_072) {
          stop("Host credential command exceeded its output limit");
        } else if (output === "stdout") {
          stdout += chunk.toString("utf8");
        } else {
          stderr += chunk.toString("utf8");
        }
      });
    }
    child.stdin.on("error", () => {
      /* An early exit may close stdin. Never print EPIPE. */
    });
    child.once("error", () => {
      failure ??= new CredentialSyncError("Could not execute a required host credential command");
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", abort);
      if (failure) {
        reject(failure);
      } else if (code !== 0) {
        reject(new CredentialSyncError("Host credential command failed; output withheld"));
      } else {
        resolve({ stdout, stderr });
      }
    });
    child.stdin.end(options.input ?? "");
  });
}

function readJson(file: string, privateState = false): unknown {
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.size > 1_048_576 ||
      (privateState &&
        (stat.uid !== process.getuid!() || (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1))
    ) {
      fail("Credential input or host state is not a safe regular file");
    }
    return JSON.parse(fs.readFileSync(fd, "utf8"));
  } finally {
    fs.closeSync(fd);
  }
}

function sourceSnapshot(file: string) {
  let value: unknown;
  try {
    value = readJson(file);
  } catch {
    fail("Codex authentication file is unreadable or invalid; source unchanged");
  }
  if (
    !isObject(value) ||
    (value.auth_mode !== undefined && value.auth_mode !== "chatgpt") ||
    !isObject(value.tokens)
  ) {
    fail("A Codex ChatGPT login with access-token metadata is required; run Codex on the host");
  }
  const access = value.tokens.access_token;
  if (
    typeof access !== "string" ||
    access.length > 65_536 ||
    !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(access)
  ) {
    fail("Codex access token is missing or malformed");
  }
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(access.split(".")[1], "base64url").toString("utf8"));
  } catch {
    fail("Codex access-token claims are invalid");
  }
  if (!isObject(claims) || !isObject(claims["https://api.openai.com/auth"])) {
    fail("Codex access token has no usable account metadata");
  }
  const accountId = claims["https://api.openai.com/auth"].chatgpt_account_id;
  if (value.tokens.account_id !== undefined && value.tokens.account_id !== accountId) {
    fail("Codex account metadata conflicts; no secret was changed");
  }
  const metadata = codexCredentialMetadata(
    {
      schemaVersion: 1,
      accountId,
      expiresAt:
        typeof claims.exp === "number" && Number.isSafeInteger(claims.exp)
          ? claims.exp * 1_000
          : NaN,
    },
    Date.now() + 120_000,
  );
  if (!metadata) {
    fail(
      "Codex account/expiry metadata is invalid or expires within two minutes; use Codex on the host, then synchronize again",
    );
  }
  // Decode metadata only, not cryptographic verification. Docker/Codex validate the bearer.
  // No refresh token is required or accessed.
  return { access, metadata };
}

function privateDirectory(directory: string): void {
  // Reject symlinked ancestors too, rather than silently placing control state in
  // a redirected workspace. Other sandbox mounts remain the host owner's boundary.
  for (
    let current = path.parse(directory).root,
      parts = directory.slice(current.length).split(path.sep);
    parts.length;
  ) {
    current = path.join(current, parts.shift()!);
    if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) {
      fail("Host credential paths must not contain symlinked directories");
    }
  }
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o777) !== 0o700) {
    fail("Host credential state directory must be owned by this user with mode 0700");
  }
}

function syncDirectory(directory: string): void {
  const descriptor = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

function writeJson(file: string, value: object): void {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const descriptor = fs.openSync(temporary, "wx", 0o600);
    try {
      fs.writeFileSync(descriptor, JSON.stringify(value) + "\n");
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    fs.renameSync(temporary, file);
    syncDirectory(path.dirname(file));
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export async function syncCodexCredential(options: {
  sourceFile: string;
  stateDirectory: string;
  enroll?: boolean;
  signal?: AbortSignal;
  lockTimeoutMs?: number;
}): Promise<void> {
  if (process.platform !== "linux") {
    fail("This synchronization command requires Linux Secret Service");
  }
  const checkout = fs.realpathSync(fileURLToPath(new URL("../", import.meta.url)));
  for (const file of [options.sourceFile, options.stateDirectory]) {
    if (!path.isAbsolute(file)) {
      fail("Host credential paths must be absolute");
    }
    let existing = path.resolve(file);
    while (!fs.existsSync(existing)) {
      existing = path.dirname(existing);
    }
    const real = fs.realpathSync(existing);
    if (real === checkout || real.startsWith(checkout + path.sep)) {
      fail("Host credentials and synchronization state must stay outside the checkout");
    }
  }
  privateDirectory(path.dirname(options.stateDirectory));
  privateDirectory(options.stateDirectory);
  const lock = path.join(options.stateDirectory, "sync.lock");
  const deadline = Date.now() + (options.lockTimeoutMs ?? 30_000);
  let descriptor: number;
  while (true) {
    if (options.signal?.aborted) {
      fail("Credential synchronization interrupted");
    }
    try {
      descriptor = fs.openSync(lock, "wx", 0o600);
      break;
    } catch (error) {
      if (!hasErrorCode(error, "EEXIST")) {
        throw error;
      }
      if (Date.now() >= deadline) {
        fail(
          "Host credential synchronization is locked; inspect running commands before removing a stale lock",
        );
      }
      await delay(50);
    }
  }
  const heldLock = fs.fstatSync(descriptor);
  const ownsLock = () => {
    const current = fs.lstatSync(lock, { throwIfNoEntry: false });
    return current?.dev === heldLock.dev && current.ino === heldLock.ino;
  };
  let mutationStarted = false;
  let releaseLock = true;
  let pending: { schemaVersion: 1; accountId: string; status: "pending" } | undefined;
  const ownerFile = path.join(options.stateDirectory, "owner.json");
  const metadataFile = path.join(options.stateDirectory, "metadata.json");
  try {
    fs.writeFileSync(descriptor, `${process.pid}\n`);
    const { access, metadata } = sourceSnapshot(options.sourceFile);
    const owner = fs.lstatSync(ownerFile, { throwIfNoEntry: false })
      ? readJson(ownerFile, true)
      : undefined;
    if (
      owner !== undefined &&
      (!isObject(owner) ||
        Object.keys(owner).sort().join(",") !== "accountId,schemaVersion,status" ||
        owner.schemaVersion !== 1 ||
        typeof owner.accountId !== "string" ||
        !["ready", "pending"].includes(String(owner.status)))
    ) {
      fail("Host credential ownership state is invalid; inspect it manually");
    }
    if (isObject(owner) && owner.status !== "ready") {
      fail(
        "Previous secret update has an uncertain outcome; inspect it manually, do not retry automatically",
      );
    }
    if (isObject(owner) && owner.accountId !== metadata.accountId) {
      fail(
        "Account switch refused: one global secret serves all consumers; stop and retire the old account explicitly",
      );
    }
    if (!owner && !options.enroll) {
      fail(
        "Initial enrollment requires explicit approval: run credential-sync --enroll on the host",
      );
    }
    if (owner && options.enroll) {
      fail("This account is already enrolled; omit --enroll");
    }
    if (fs.lstatSync(metadataFile, { throwIfNoEntry: false })) {
      const previous = codexCredentialMetadata(readJson(metadataFile, true), 0);
      if (!isObject(owner) || !previous || previous.accountId !== owner.accountId) {
        fail("Host metadata is orphaned or inconsistent; inspect it manually");
      }
    }
    const command = (executable: string, args: string[], input?: string) =>
      credentialCommand(executable, args, {
        ...(options.signal ? { signal: options.signal } : {}),
        ...(input !== undefined ? { input } : {}),
      });
    const bus = await command("busctl", [
      "--user",
      "call",
      "org.freedesktop.DBus",
      "/org/freedesktop/DBus",
      "org.freedesktop.DBus",
      "NameHasOwner",
      "s",
      "org.freedesktop.secrets",
    ]);
    if (bus.stdout.trim() !== "b true") {
      fail("A running host Secret Service is required; disk fallback is not approved");
    }
    const global = await command("sbx", [
      "--no-input",
      "secret",
      "ls",
      "--global",
      "--service",
      codexService,
      "--quiet",
    ]);
    const all = await command("sbx", [
      "--no-input",
      "secret",
      "ls",
      "--service",
      codexService,
      "--quiet",
    ]);
    const names = (output: string) => output.trim().split(/\r?\n/).filter(Boolean).sort();
    const globalNames = names(global.stdout);
    if (JSON.stringify(globalNames) !== JSON.stringify(names(all.stdout))) {
      fail(
        "Scoped service overrides or ambiguous secret listings exist; inspect names only, no overrides were changed",
      );
    }
    if ((!owner && globalNames.length) || (owner && globalNames.length !== 1)) {
      fail(
        "Global secret ownership/existence does not match enrollment; refusing to overwrite or adopt it",
      );
    }
    let before: boolean;
    try {
      before = checkHostServiceKeyring(codexService, undefined, commandEnvironment());
    } catch {
      fail("Secret Service metadata is inconclusive; no update attempted");
    }
    if (before !== Boolean(owner)) {
      fail("Secret Service record does not match enrollment; storage backend is unconfirmed");
    }
    if (!ownsLock()) {
      fail("Host synchronization lock ownership was lost; inspect it manually");
    }
    pending = { schemaVersion: 1, accountId: metadata.accountId, status: "pending" };
    // Persist uncertainty BEFORE calling the mutating command. A crash leaves a
    // manual-review boundary, not a future automatic overwrite or stale metadata.
    writeJson(ownerFile, pending);
    fs.rmSync(metadataFile, { force: true });
    syncDirectory(options.stateDirectory);
    mutationStarted = true;
    const stored = await command(
      "sbx",
      ["--no-input", "secret", "set", codexService, ...(owner ? ["--force"] : [])],
      access + "\n",
    );
    if (
      /no keychain|stored on disk|file permissions rather than/i.test(stored.stdout + stored.stderr)
    ) {
      fail("Docker reported disk fallback; metadata was not published");
    }
    let confirmed: boolean;
    try {
      confirmed = checkHostServiceKeyring(codexService, undefined, commandEnvironment());
    } catch {
      fail("Post-update Secret Service metadata is inconclusive");
    }
    if (!confirmed) {
      fail("Updated service record was not identified in Secret Service metadata");
    }
    if (!codexCredentialMetadata(metadata)) {
      fail("Access-token snapshot expired during synchronization");
    }
    if (!ownsLock()) {
      fail("Host synchronization lock ownership was lost; inspect it manually");
    }
    writeJson(metadataFile, metadata);
    writeJson(ownerFile, { ...pending, status: "ready" });
  } catch (error) {
    // Publication can fail after a confirmed native write too. Invalidate our
    // handoff and restore pending review; this never retries a native mutation.
    if (mutationStarted && ownsLock()) {
      try {
        const published = fs.lstatSync(metadataFile, { throwIfNoEntry: false });
        if (published?.isFile() || published?.isSymbolicLink()) {
          fs.rmSync(metadataFile);
        }
        writeJson(ownerFile, pending!);
      } catch {
        // If even private bookkeeping is unwritable, retain the lock as a
        // manual-review gate rather than allowing a later automatic overwrite.
        releaseLock = false;
      }
    }
    const message = safeMessage(error);
    fail(
      mutationStarted
        ? `${message}. The global secret may have changed; handoff metadata must not be used. Inspect manually, never retry automatically.`
        : message,
    );
  } finally {
    const ours = ownsLock();
    fs.closeSync(descriptor);
    if (ours && releaseLock) {
      fs.rmSync(lock);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) {
    console.log(usage);
  } else if (args.length > 1 || (args.length === 1 && args[0] !== "--enroll")) {
    console.error(usage);
    process.exitCode = 2;
  } else {
    const abort = new AbortController();
    const stop = () => abort.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      await syncCodexCredential({
        sourceFile: path.join(
          process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
          "auth.json",
        ),
        stateDirectory: path.join(
          process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local/state"),
          "sbx-pi/credentials",
          codexService,
        ),
        enroll: args[0] === "--enroll",
        signal: abort.signal,
      });
      console.log(
        "Codex access-token snapshot synchronized; host-only metadata published. No sandbox was started.",
      );
    } catch (error) {
      console.error(safeMessage(error));
      process.exitCode = 1;
    } finally {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
    }
  }
}
