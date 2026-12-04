// Host-only native-command boundary shared by synchronization and read-only checks.
import { spawn } from "node:child_process";
import { codexService } from "./codex-credential-metadata.mts";

export type CredentialListing =
  { status: "ok" | "unexpected"; count: number } | { status: "unavailable"; count: null };

export function credentialListing(output: string | undefined): CredentialListing {
  if (output === undefined) {
    return { status: "unavailable", count: null };
  }
  const names = output.trim() ? output.trim().split(/\s+/) : [];
  return {
    status: names.every((name) => name === codexService) ? "ok" : "unexpected",
    count: names.length,
  };
}

export class CredentialCommandError extends Error {}

export function credentialDiskFallbackReported(result: {
  stdout: string;
  stderr: string;
}): boolean {
  return /no keychain|stored on disk|file permissions rather than/i.test(
    result.stdout + result.stderr,
  );
}

// Deliberately exclude ambient provider credentials, Node preloads and debugging.
// Local sbx/busctl need the user's home, configuration and desktop D-Bus session.
export function credentialCommandEnvironment(): NodeJS.ProcessEnv {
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
    throw new CredentialCommandError("Credential synchronization interrupted");
  }
  return await new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      env: credentialCommandEnvironment(),
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let size = 0;
    let failure: CredentialCommandError | undefined;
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
      failure ??= new CredentialCommandError(message);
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
      failure ??= new CredentialCommandError(
        "Could not execute a required host credential command",
      );
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", abort);
      if (failure) {
        reject(failure);
      } else if (code !== 0) {
        reject(new CredentialCommandError("Host credential command failed; output withheld"));
      } else {
        resolve({ stdout, stderr });
      }
    });
    child.stdin.end(options.input ?? "");
  });
}
