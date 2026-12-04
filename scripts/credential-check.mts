// Host-only, read-only preparation for explicit credential enrollment review.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { codexService } from "./codex-credential-metadata.mts";
import {
  checkHostServiceKeyring,
  serviceKeyringFailureSummary,
} from "./credential-keyring-check.mts";
import {
  credentialCommand,
  credentialCommandEnvironment,
  credentialDiskFallbackReported,
  credentialListing,
} from "./host-credential-command.mts";

const usage = `Usage: ./scripts/credential-check
       ./scripts/credential-check --help

Linux host only. Read-only snapshot for the global openai-codex service.
Checks sbx version, Secret Service ownership, names-only global/all-scopes
listings, and service-identifying keyring metadata. No secret values requested.
Never reads Codex/Pi auth files or enrollment state, writes secrets, cleans up,
refreshes credentials, starts a sandbox, or changes approvals/trust.
Native commands are bounded and their raw output is withheld.

Exit 0 means these observations are consistent, NOT approval/readiness to enroll.
Source/account/ownership, private path placement and Docker backend selection
still require separate review. No automatic enrollment or recovery follows.
`;

export async function checkCodexCredentialHost(options: { signal?: AbortSignal } = {}) {
  if (process.platform !== "linux") {
    throw new Error("This host check requires Linux Secret Service");
  }
  const checkCancellation = () => {
    if (options.signal?.aborted) {
      throw new Error("Host credential check interrupted");
    }
  };
  let diskFallbackReported = false;
  const read = async (executable: string, args: string[]) => {
    checkCancellation();
    try {
      const result = await credentialCommand(executable, args, options);
      diskFallbackReported ||= credentialDiskFallbackReported(result);
      return result.stdout;
    } catch {
      checkCancellation();
      // A failed read is unavailable, not an empty list. Never forward errors.
      return undefined;
    }
  };
  const version = await read("sbx", ["--version"]);
  const nativeVersion = version?.match(/\bsbx version v(\d+\.\d+\.\d+)\b/)?.[1] ?? null;
  const bus = await read("busctl", [
    "--user",
    "call",
    "org.freedesktop.DBus",
    "/org/freedesktop/DBus",
    "org.freedesktop.DBus",
    "NameHasOwner",
    "s",
    "org.freedesktop.secrets",
  ]);
  const secretService =
    bus?.trim() === "b true"
      ? "running"
      : bus?.trim() === "b false"
        ? "not-running"
        : "unavailable";
  const global = credentialListing(
    await read("sbx", [
      "--no-input",
      "secret",
      "ls",
      "--global",
      "--service",
      codexService,
      "--quiet",
    ]),
  );
  const all = credentialListing(
    await read("sbx", ["--no-input", "secret", "ls", "--service", codexService, "--quiet"]),
  );
  const scopeCheck =
    global.status !== "ok" || all.status !== "ok"
      ? "inconclusive"
      : global.count !== all.count || global.count > 1
        ? "refused"
        : "no-visible-override";
  let keyringMetadata: "identified" | "not-identified" | "inconclusive" | "not-checked" =
    "not-checked";
  let keyringMetadataDiagnostic: string | null = null;
  checkCancellation();
  if (secretService === "running") {
    try {
      keyringMetadata = checkHostServiceKeyring(
        codexService,
        undefined,
        credentialCommandEnvironment(),
      )
        ? "identified"
        : "not-identified";
    } catch (error) {
      keyringMetadata = "inconclusive";
      keyringMetadataDiagnostic = serviceKeyringFailureSummary(error);
    }
  }
  checkCancellation();
  const observationsConsistent =
    nativeVersion !== null &&
    secretService === "running" &&
    !diskFallbackReported &&
    scopeCheck === "no-visible-override" &&
    (global.count === 0 ? keyringMetadata === "not-identified" : keyringMetadata === "identified");
  return {
    service: codexService,
    nativeVersion,
    secretService,
    global,
    all,
    scopeCheck,
    keyringMetadata,
    keyringMetadataDiagnostic,
    diskFallbackReported,
    observationsConsistent,
    limitations: [
      "Read-only snapshot, not enrollment approval or synchronization validation.",
      "Codex/Pi auth files, ownership state and mount placement were not inspected.",
      "Matching metadata supports but does not trace Docker's selected storage backend.",
      "Native output and unrelated keyring metadata are withheld; no automatic recovery follows.",
    ],
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) {
    console.log(usage);
  } else if (args.length) {
    console.error(usage);
    process.exitCode = 2;
  } else if (process.platform !== "linux") {
    console.error("This host check requires Linux Secret Service");
    process.exitCode = 1;
  } else {
    const abort = new AbortController();
    const interrupt = () => abort.abort();
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", interrupt);
    try {
      const result = await checkCodexCredentialHost({ signal: abort.signal });
      console.log(JSON.stringify(result, null, 2));
      if (!result.observationsConsistent) {
        process.exitCode = 1;
      }
    } catch {
      console.error(
        abort.signal.aborted
          ? "Host credential check interrupted; no changes requested"
          : "Host credential check failed; private details withheld",
      );
      process.exitCode = 1;
    } finally {
      process.removeListener("SIGINT", interrupt);
      process.removeListener("SIGTERM", interrupt);
    }
  }
}
