import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isMap, parse, parseDocument, stringify } from "yaml";
import type { ResolvedConfig } from "./launcher-types.mts";
import { codexService } from "./codex-credential-metadata.mts";
import { errorMessage, hasErrorCode, isObject } from "./runtime-validation.mts";

type EnvironmentMetadata = Partial<Record<"schemaVersion" | "agent" | "name", unknown>>;

// Inspect only the fields the launcher needs. Docker owns validation, merging,
// argument expansion, path resolution, approval, and provisioning.
export function inspectEnvironment(files: string[], agent: string): EnvironmentMetadata {
  const result: EnvironmentMetadata = {};
  for (const file of files) {
    let value: unknown;
    try {
      value = parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
      throw new Error(`${file}: ${errorMessage(error)}`, { cause: error });
    }
    if (!isObject(value)) {
      throw new Error(`${file}: environment must be a YAML mapping`);
    }
    for (const key of ["schemaVersion", "agent", "name"] as const) {
      if (Object.hasOwn(value, key)) {
        result[key] = value[key];
      }
    }
  }
  if (result.agent !== undefined && result.agent !== agent) {
    throw new Error(`sbx-pi requires agent: ${agent}; use sbx env for other agents`);
  }
  return result;
}

function writePrivateYaml(file: string, value: unknown, header = ""): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, header + stringify(value), { flag: "wx", mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function writeNetworkKit(config: ResolvedConfig, directory: string): string | null {
  if (!config.networkAllow.length) {
    return null;
  }
  // Keep v3 sources separate from persisted network-kit/spec.yaml artifacts:
  // that reserved filename would force sbx to use its legacy parser.
  const kit = path.join(directory, "network-policy");
  writePrivateYaml(
    path.join(kit, "network-policy.yaml"),
    {
      schemaVersion: "3",
      kind: "mixin",
      capabilities: [
        {
          type: "com.docker.sandbox/network-policy@1",
          config: {
            install: { allow: config.networkAllow },
            runtime: { allow: config.networkAllow },
          },
        },
      ],
    },
    "# syntax=docker/sandbox-kit:3\n",
  );
  return kit;
}

export function environmentOverlayFile(config: ResolvedConfig): string {
  return path.join(
    path.dirname(config.stateFile),
    path.basename(config.stateFile, ".json"),
    "pi.sbxenv.yaml",
  );
}

export function writeEnvironmentOverlay(config: ResolvedConfig): string {
  const file = environmentOverlayFile(config);
  const directory = path.dirname(file);
  const agent = path.basename(config.baseKitDirectory);
  const metadata = inspectEnvironment(config.environmentFiles, agent);
  const overlay: {
    agent: string;
    kits: string[];
    additionalWorkspaces: { path: string }[];
    bindings: Record<string, { apiKey: { domains: string[] } }>;
    schemaVersion?: string;
    name?: string | null;
  } = {
    agent,
    kits: [config.baseKitDirectory],
    additionalWorkspaces: [{ path: config.sessionDirectory }],
    // Native environment planning owns approval, even with a detached start.
    // Declaring a request here is not permission to inject the credential.
    bindings: { [codexService]: { apiKey: { domains: ["chatgpt.com"] } } },
  };
  if (metadata.schemaVersion === undefined) {
    overlay.schemaVersion = "1";
  }
  const networkKit = writeNetworkKit(config, directory);
  if (networkKit) {
    overlay.kits.push(networkKit);
  }
  if (metadata.name === undefined) {
    overlay.name = config.sandboxName;
  }
  // Keep the path stable across launches: Docker records approval by environment
  // identity, including ordered file paths. Never write into the agent workspace.
  writePrivateYaml(file, overlay);
  return file;
}

// Detached starts can succeed with a credential withheld, and existing sandboxes
// need not re-provision bindings. Never enter Pi on an OAuth-only/missing approval.
export function verifyCredentialBinding(): void {
  const file = path.join(
    process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"),
    "sbx",
    "credentials.yaml",
  );
  let value: unknown;
  try {
    value = parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (!hasErrorCode(error, "ENOENT")) {
      throw new Error("Host credential approvals could not be checked; Pi was not started", {
        cause: error,
      });
    }
  }
  const binding =
    isObject(value) && isObject(value.bindings) ? value.bindings[codexService] : undefined;
  const apiKey = isObject(binding) ? binding.apiKey : undefined;
  if (
    !isObject(apiKey) ||
    !Array.isArray(apiKey.domains) ||
    !apiKey.domains.every((domain) => typeof domain === "string") ||
    !apiKey.domains.includes("chatgpt.com")
  ) {
    throw new Error(
      "Missing Docker credential approval: openai-codex needs apiKey.domains: [chatgpt.com] in the host sbx credentials.yaml. OAuth approval is not sufficient. Review the native environment plan or approve that binding on the host; Pi was not started. Do not re-enroll or recreate merely to repair approval.",
    );
  }
}

// Launches and sbxenv-create write project configuration. Preserve all unrelated
// YAML fields and comments; refuse indirect writes and concurrent launcher edits.
export function saveEnvironment(
  file: string,
  kits: string[] | undefined,
  agent: string,
  createOnly = false,
): boolean {
  const lock = `${file}.lock`;
  let descriptor: number;
  try {
    descriptor = fs.openSync(lock, "wx", 0o600);
  } catch (error) {
    if (hasErrorCode(error, "EEXIST")) {
      throw new Error(
        `Configuration is locked: ${lock}. Check for another launcher or a stale lock.`,
        {
          cause: error,
        },
      );
    }
    throw error;
  }
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const existing = fs.lstatSync(file, { throwIfNoEntry: false });
    if (existing && createOnly) {
      throw new Error(`Environment already exists: ${file}; refusing to overwrite`);
    }
    if (existing && !existing.isFile()) {
      throw new Error(`Refusing to replace non-regular environment file: ${file}`);
    }
    let content: string;
    let changed = false;
    if (existing) {
      const source = fs.readFileSync(file, "utf8");
      const document = parseDocument(source);
      if (document.errors.length || !isMap(document.contents)) {
        throw new Error(`${file}: environment must be valid YAML with a mapping`);
      }
      if (
        kits === undefined ||
        JSON.stringify(document.toJS().kits ?? []) === JSON.stringify(kits)
      ) {
        return false;
      }
      document.set("kits", kits);
      content = document.toString();
      changed = true;
    } else {
      content =
        "# Docker Sandbox settings. sbx-pi adds its Pi kit and persistent session mount.\n" +
        stringify({
          schemaVersion: "1",
          agent,
          workspace: ".",
          kits: kits ?? [],
          sandboxOptions: { memory: "2g" },
        });
      changed = kits !== undefined && kits.length > 0;
    }
    fs.writeFileSync(temporary, content, {
      flag: "wx",
      mode: existing ? existing.mode & 0o777 : 0o644,
    });
    if (existing) {
      // writeFileSync's mode is filtered by the current umask.
      fs.chmodSync(temporary, existing.mode & 0o777);
      fs.renameSync(temporary, file);
    } else {
      // Publish without overwriting a file created since the existence check.
      fs.linkSync(temporary, file);
    }
    console.error(`${existing ? "Updated" : "Created"} ${file}`);
    return changed;
  } finally {
    fs.rmSync(temporary, { force: true });
    fs.closeSync(descriptor);
    fs.rmSync(lock, { force: true });
  }
}
