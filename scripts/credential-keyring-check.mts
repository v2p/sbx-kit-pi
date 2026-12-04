import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const probeName = "sbx-pi-credential-probe";
type ReadProperty = (object: string, iface: string, property: string) => string;
type Trace = (summary: string) => void;
class MetadataCheckError extends Error {}

export function serviceKeyringFailureSummary(error: unknown): string {
  // Only errors constructed here contain safe, fixed diagnostics. Never forward
  // an arbitrary exception message, busctl stderr, label, attribute or object path.
  return error instanceof MetadataCheckError
    ? error.message
    : "metadata read failed (details suppressed)";
}

function busctlFailure(error: unknown): MetadataCheckError {
  if (!error || typeof error !== "object") {
    return new MetadataCheckError("busctl failed");
  }
  if ("code" in error) {
    if (error.code === "ENOENT") {
      return new MetadataCheckError("busctl executable not found");
    }
    if (error.code === "ETIMEDOUT") {
      return new MetadataCheckError("busctl timed out");
    }
    if (error.code === "ENOBUFS") {
      return new MetadataCheckError("busctl reply exceeded the metadata size limit");
    }
  }
  const stderr = "stderr" in error && typeof error.stderr === "string" ? error.stderr : "";
  const dbusError = [
    "org.freedesktop.DBus.Error.AccessDenied",
    "org.freedesktop.DBus.Error.ServiceUnknown",
    "org.freedesktop.DBus.Error.NameHasNoOwner",
    "org.freedesktop.DBus.Error.UnknownObject",
    "org.freedesktop.DBus.Error.UnknownInterface",
    "org.freedesktop.DBus.Error.UnknownProperty",
    "org.freedesktop.DBus.Error.UnknownMethod",
    "org.freedesktop.DBus.Error.NoReply",
    "org.freedesktop.DBus.Error.Timeout",
    "org.freedesktop.Secret.Error.IsLocked",
    "org.freedesktop.Secret.Error.NoSuchObject",
  ].find((name) => stderr.includes(name));
  if (dbusError) {
    return new MetadataCheckError(dbusError);
  }
  const status = "status" in error && typeof error.status === "number" ? error.status : "unknown";
  return new MetadataCheckError(`busctl failed (exit ${status}; error body withheld)`);
}

function objectPaths(value: string, stage: string): string[] {
  // Object paths have an ASCII-only grammar. Accept whitespace-separated busctl
  // output, including wrapped arrays, without interpreting application metadata.
  const match = /^ao\s+(\d+)([\s\S]*)$/.exec(value.trim());
  if (!match) {
    throw new MetadataCheckError(
      `${stage}: invalid Secret Service object-list encoding (expected ao)`,
    );
  }
  const count = Number(match[1]);
  if (count > 2_000) {
    throw new MetadataCheckError(`${stage}: Secret Service object-list limit exceeded (2000)`);
  }
  const paths = [...match[2].matchAll(/"(\/[A-Za-z0-9_/]*)"/g)].map((item) => item[1]);
  if (paths.length !== count) {
    throw new MetadataCheckError(
      `${stage}: incomplete Secret Service object list (declared ${count}, parsed ${paths.length})`,
    );
  }
  if (match[2].replace(/"\/[A-Za-z0-9_/]*"/g, "").trim()) {
    throw new MetadataCheckError(`${stage}: invalid Secret Service object-list syntax`);
  }
  return paths;
}

export function findServiceKeyringRecord(
  service: string,
  read: ReadProperty,
  trace: Trace = () => {},
): boolean {
  if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(service)) {
    throw new MetadataCheckError("Invalid service identifier");
  }
  const match = new RegExp(`(^|[^A-Za-z0-9_-])${service}($|[^A-Za-z0-9_-])`);
  const readAt = (object: string, iface: string, property: string, stage: string) => {
    try {
      return read(object, iface, property);
    } catch (error) {
      throw new MetadataCheckError(`${stage}: ${serviceKeyringFailureSummary(error)}`);
    }
  };
  const collections = objectPaths(
    readAt(
      "/org/freedesktop/secrets",
      "org.freedesktop.Secret.Service",
      "Collections",
      "Service.Collections",
    ),
    "Service.Collections",
  );
  trace(`Service.Collections: read OK; ${collections.length} collection(s)`);
  let inspected = 0;
  for (const [index, collection] of collections.entries()) {
    const stage = `Collection[${index + 1}].Items`;
    const items = objectPaths(
      readAt(collection, "org.freedesktop.Secret.Collection", "Items", stage),
      stage,
    );
    trace(`${stage}: read OK; ${items.length} item(s)`);
    for (const item of items) {
      if (++inspected > 2_000) {
        throw new MetadataCheckError("Secret Service metadata scan limit reached (2000 items)");
      }
      // Metadata only: no GetSecret/GetSecrets, OpenSession, Unlock, or writes.
      const attributes = readAt(
        item,
        "org.freedesktop.Secret.Item",
        "Attributes",
        `Item[${inspected}].Attributes`,
      );
      if (!attributes.startsWith("a{ss} ")) {
        throw new MetadataCheckError(
          `Item[${inspected}].Attributes: invalid attribute metadata (expected a{ss})`,
        );
      }
      if (match.test(attributes)) {
        trace(`Metadata scan: matched item ${inspected}; labels/attributes withheld`);
        return true;
      }
      const label = readAt(
        item,
        "org.freedesktop.Secret.Item",
        "Label",
        `Item[${inspected}].Label`,
      );
      if (!label.startsWith('s "')) {
        throw new MetadataCheckError(
          `Item[${inspected}].Label: invalid label metadata (expected s)`,
        );
      }
      if (match.test(label)) {
        trace(`Metadata scan: matched item ${inspected}; labels/attributes withheld`);
        return true;
      }
    }
  }
  trace(`Metadata scan: completed; ${inspected} item(s) inspected`);
  return false;
}

export function checkHostServiceKeyring(
  service: string,
  trace?: Trace,
  env?: NodeJS.ProcessEnv,
): boolean {
  const deadline = Date.now() + 20_000;
  return findServiceKeyringRecord(
    service,
    (object, iface, property) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new MetadataCheckError("Secret Service metadata scan timed out (20 seconds)");
      }
      try {
        // Capture output locally; neither unrelated metadata nor error bodies are printed.
        return execFileSync(
          "busctl",
          [
            "--user",
            "--no-pager",
            "get-property",
            "org.freedesktop.secrets",
            object,
            iface,
            property,
          ],
          {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            ...(env ? { env } : {}),
            timeout: Math.min(3_000, remaining),
            killSignal: "SIGKILL",
            maxBuffer: 262_144,
          },
        ).trim();
      } catch (error) {
        throw busctlFailure(error);
      }
    },
    trace,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const usage =
    "Usage: ./scripts/credential-keyring-check [--diagnose]\nRead-only metadata check for the paused synthetic probe. Never retrieves secret values.\n--diagnose prints operation names and counts only, never item metadata.";
  if (process.argv.length === 3 && ["--help", "-h"].includes(process.argv[2])) {
    console.log(usage);
  } else if (
    process.argv.length !== 2 &&
    !(process.argv.length === 3 && process.argv[2] === "--diagnose")
  ) {
    console.error(usage);
    process.exitCode = 2;
  } else {
    try {
      if (
        checkHostServiceKeyring(
          probeName,
          process.argv[2] === "--diagnose" ? (summary) => console.log(summary) : undefined,
        )
      ) {
        console.log(
          `FOUND: ${probeName} in Secret Service item metadata. No secret values were read.\nYou can answer y in the paused probe terminal.`,
        );
      } else {
        console.log(
          `NOT FOUND: no item metadata identified ${probeName}. No secret values were read.\nLeave the probe paused or answer n; do not assume keyring storage.`,
        );
        process.exitCode = 1;
      }
    } catch (error) {
      console.error(
        `INCONCLUSIVE: ${serviceKeyringFailureSummary(error)}. No secret values were requested.\nDo not answer y based on this check; share this summary, not keyring values.`,
      );
      process.exitCode = 1;
    }
  }
}
