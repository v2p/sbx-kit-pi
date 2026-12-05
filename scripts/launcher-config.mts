#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "smol-toml";
import {
  inspectEnvironment,
  environmentOverlayFile,
  writeEnvironmentOverlay,
  verifyCredentialBinding,
  saveEnvironment,
} from "./launcher-environment.mts";
import { isMethod } from "./host-rpc-protocol.mts";
import { allowedMethods } from "./host-rpc-listener.mts";
import { resolveHandlers } from "./host-rpc-handlers.mts";
import type {
  AppliedConfig,
  ConfigReport,
  Preferences,
  ResolvedConfig,
} from "./launcher-types.mts";
import { errorMessage, hasErrorCode, isObject } from "./runtime-validation.mts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const home = os.homedir();

function string(value: unknown, label: string): string {
  // Reject control characters before passing configuration through the NUL-delimited protocol.
  // eslint-disable-next-line no-control-regex
  if (typeof value !== "string" || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`${label} must be a nonempty string without control characters`);
  }
  return value;
}

function load(file: string, global = false): Preferences {
  let config: Record<string, unknown>;
  try {
    config = parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${file}: ${errorMessage(error)}`, { cause: error });
  }
  const allowed = global
    ? ["schema_version", "kit_aliases", "host_rpc"]
    : ["schema_version", "network"];
  for (const key of Object.keys(config)) {
    if (!allowed.includes(key)) {
      throw new Error(`${file}: unknown setting ${key}`);
    }
  }
  if (config.schema_version !== 1) {
    throw new Error(`${file}: schema_version must be 1`);
  }
  if (config.host_rpc !== undefined) {
    const rpc = config.host_rpc;
    if (
      !isObject(rpc) ||
      Object.keys(rpc).some((key) => !["allow", "handlers"].includes(key)) ||
      (rpc.allow !== undefined &&
        (!Array.isArray(rpc.allow) || rpc.allow.some((method: unknown) => !isMethod(method))))
    ) {
      throw new Error(
        `${file}: host_rpc must contain only an allow array and a handlers table of built-in methods`,
      );
    }
    if (rpc.handlers !== undefined) {
      resolveHandlers(rpc.handlers, path.dirname(file));
    }
  }
  if (config.network !== undefined) {
    if (
      !isObject(config.network) ||
      Object.keys(config.network).some((key) => key !== "allow") ||
      !Array.isArray(config.network.allow)
    ) {
      throw new Error(`${file}: network must contain only an allow array`);
    }
    config.network.allow.forEach((value) => string(value, `${file}: network host`));
  }
  if (config.kit_aliases !== undefined) {
    if (!isObject(config.kit_aliases)) {
      throw new Error(`${file}: kit_aliases must be a table`);
    }
    for (const [name, value] of Object.entries(config.kit_aliases)) {
      if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
        throw new Error(`${file}: invalid alias ${name}`);
      }
      const reference = string(value, `${file}: alias ${name}`);
      if (reference.startsWith("@")) {
        throw new Error(`${file}: aliases cannot reference aliases`);
      }
    }
  }
  // Every supported field has been validated; unknown settings were rejected.
  return config as unknown as Preferences;
}

function globalConfigFile() {
  return path.join(
    process.env.XDG_CONFIG_HOME || path.join(home, ".config"),
    "sbx-pi",
    "global.toml",
  );
}

function hostRpcConfig(global: Partial<Preferences>, file: string) {
  const value = process.env.SBX_PI_HOST_RPC_ALLOW ?? global.host_rpc?.allow?.join(",");
  const hostRpcAllow = [...allowedMethods(value, true)].join(",") || "off";
  const hostRpcHandlerCwd = fs.existsSync(file) ? path.dirname(file) : home;
  const hostRpcHandlers = resolveHandlers(global.host_rpc?.handlers, hostRpcHandlerCwd);
  const hostRpcPolicySource =
    process.env.SBX_PI_HOST_RPC_ALLOW !== undefined
      ? "SBX_PI_HOST_RPC_ALLOW"
      : global.host_rpc?.allow !== undefined
        ? file
        : "built-in defaults";
  return { hostRpcAllow, hostRpcPolicySource, hostRpcHandlerCwd, hostRpcHandlers };
}

function createAlias(args: string[]): void {
  const replace = args.includes("--replace");
  const positional = args.filter((arg) => arg !== "--replace");
  if (positional.length !== 2 || args.length !== positional.length + Number(replace)) {
    throw new Error("Usage: sbx-pi alias-set NAME KIT [--replace]");
  }
  const [name, reference] = positional;
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
    throw new Error(
      "Alias names must contain only letters, digits, underscores, or hyphens (without @)",
    );
  }
  string(reference, "Kit reference");
  if (reference.startsWith("@")) {
    throw new Error("Aliases cannot reference aliases");
  }
  if (name.startsWith("--") || reference.startsWith("--")) {
    throw new Error("Usage: sbx-pi alias-set NAME KIT [--replace]");
  }
  // Unlike hand-written global TOML, command-line paths are invocation-relative.
  const ref =
    reference.startsWith(".") || path.isAbsolute(reference)
      ? path.resolve(fs.realpathSync(process.cwd()), reference)
      : reference;
  const file = globalConfigFile();
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  let descriptor;
  try {
    descriptor = fs.openSync(lock, "wx", 0o600);
  } catch (error) {
    if (hasErrorCode(error, "EEXIST")) {
      throw new Error(
        `Global configuration is locked: ${lock}. Retry, or remove a stale lock after checking no alias command is running.`,
        { cause: error },
      );
    }
    throw error;
  }
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const existing = fs.lstatSync(file, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) {
      throw new Error(`Refusing to replace non-regular configuration file: ${file}`);
    }
    const config: Preferences = existing ? load(file, true) : { schema_version: 1 };
    if (Object.hasOwn(config.kit_aliases ?? {}, name) && !replace) {
      throw new Error(`Kit alias @${name} already exists; use --replace to change it`);
    }
    config.kit_aliases = { ...config.kit_aliases, [name]: ref };
    fs.writeFileSync(temporary, stringify(config) + "\n", { flag: "wx", mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
    fs.closeSync(descriptor);
    fs.rmSync(lock, { force: true });
  }
  console.log(`Saved @${name} = ${JSON.stringify(ref)} in ${file}`);
}

function resolve(args: string[], launch = false): ResolvedConfig {
  const cwd = fs.realpathSync(process.cwd());
  let projectFile: string | undefined;
  const environmentFiles: string[] = [];
  const nativeArguments: string[] = [];
  let cliKits: string[] | undefined;
  let cliHosts: string[] | undefined;
  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case "--config":
        projectFile = path.resolve(cwd, string(args[++i], "--config"));
        break;
      case "--allow-host":
        (cliHosts ??= []).push(string(args[++i], "--allow-host"));
        break;
      case "--env-arg":
      case "--env-args-file": {
        const option = args[i];
        const value = string(args[++i], option);
        nativeArguments.push(
          option,
          option === "--env-args-file" ? path.resolve(cwd, value) : value,
        );
        break;
      }
      case "--env": {
        let file = path.resolve(cwd, string(args[++i], "--env"));
        if (fs.statSync(file).isDirectory()) {
          file = path.join(file, "sbxenv.yaml");
        }
        environmentFiles.push(file);
        break;
      }
      case "--kit":
        (cliKits ??= []).push(string(args[++i], "--kit"));
        break;
      case "--no-kits":
        cliKits = [];
        break;
      default:
        throw new Error(`Unknown configuration option: ${args[i]}`);
    }
  }
  if (projectFile && environmentFiles.length) {
    throw new Error("--config and --env cannot be combined; put sbx-pi.toml beside sbxenv.yaml");
  }
  let projectDirectory = projectFile ? path.dirname(projectFile) : cwd;
  if (environmentFiles.length) {
    projectDirectory = path.dirname(environmentFiles[0]);
    const candidate = path.join(projectDirectory, "sbx-pi.toml");
    if (fs.existsSync(candidate)) {
      projectFile = candidate;
    }
  } else if (!projectFile) {
    let dir = cwd;
    while (true) {
      const candidate = path.join(dir, "sbx-pi.toml");
      const environment = path.join(dir, "sbxenv.yaml");
      if (fs.existsSync(candidate) || fs.existsSync(environment)) {
        projectDirectory = dir;
        if (fs.existsSync(candidate)) {
          projectFile = candidate;
        }
        if (fs.existsSync(environment)) {
          environmentFiles.push(environment);
        }
        break;
      }
      const parent = path.dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
  }
  const explicitEnvironment = environmentFiles.length > 0;
  if (!environmentFiles.length) {
    environmentFiles.push(path.join(projectDirectory, "sbxenv.yaml"));
  }
  const globalFile = globalConfigFile();
  const global: Partial<Preferences> = fs.existsSync(globalFile) ? load(globalFile, true) : {};
  const project: Partial<Preferences> = projectFile ? load(projectFile) : {};
  const workspace = fs.realpathSync(projectDirectory);
  const environmentExists = fs.existsSync(environmentFiles[0]);
  const environment =
    explicitEnvironment || environmentExists
      ? inspectEnvironment(environmentFiles, path.basename(root))
      : {};
  const networkAllow = cliHosts ?? project.network?.allow ?? [];
  if (cliKits !== undefined && !launch) {
    throw new Error(
      "--kit/--no-kits write project configuration and are only accepted when launching",
    );
  }
  if (cliKits !== undefined && environmentFiles.length !== 1) {
    throw new Error(
      "--kit/--no-kits require a single environment file; edit layered YAML explicitly",
    );
  }
  const resolveReference = (ref: string, dir: string): string => {
    if (ref.startsWith("@")) {
      const alias = ref.slice(1);
      if (!Object.hasOwn(global.kit_aliases ?? {}, alias)) {
        throw new Error(`Unknown kit alias: ${ref}`);
      }
      return resolveReference(global.kit_aliases![alias], path.dirname(globalFile));
    }
    return ref.startsWith(".") || path.isAbsolute(ref) ? path.resolve(dir, ref) : ref;
  };
  // Persist concrete, portable references. CLI paths are invocation-relative;
  // aliases resolve beside personal configuration, never beside the project.
  const kits = cliKits?.map((value) => {
    const ref = resolveReference(value, cwd);
    if (ref.startsWith("--")) {
      throw new Error(`Invalid kit reference: ${ref}`);
    }
    if (!path.isAbsolute(ref)) {
      return ref;
    }
    const relative = path.relative(workspace, ref);
    if (relative === ".." || relative.startsWith(`..${path.sep}`)) {
      throw new Error(
        `Cannot persist host-only kit path: ${ref}. Place local kits inside the project or use a pinned remote reference.`,
      );
    }
    return `./${relative.split(path.sep).join("/")}`;
  });
  const { hostRpcAllow, hostRpcPolicySource, hostRpcHandlerCwd, hostRpcHandlers } = hostRpcConfig(
    global,
    globalFile,
  );
  const suffix = execFileSync("git", ["hash-object", "--stdin"], {
    input: workspace,
    encoding: "utf8",
  })
    .trim()
    .slice(0, 12);
  const projectName = path.basename(workspace);
  const defaultSandboxName = `pi-openai-codex-${projectName}-${suffix}`;
  // Parameterized names are resolved by Docker, never by this launcher.
  const sandboxName =
    environment?.name === undefined
      ? defaultSandboxName
      : typeof environment.name === "string" && !environment.name.includes("${{")
        ? string(environment.name, "Environment name")
        : null;
  const baseKitFingerprint = hash(fs.readFileSync(path.join(root, "sbx-kit-pi.yaml")));
  const fingerprint = hash(
    JSON.stringify({
      workspace,
      baseKitFingerprint,
      networkAllow,
    }),
  );
  const kitsChanged =
    launch && (!environmentExists || kits !== undefined)
      ? saveEnvironment(environmentFiles[0], kits, path.basename(root))
      : false;
  return {
    schemaVersion: 1,
    workspace,
    sessionDirectory: path.join(home, "pi-sessions-backup", `${projectName}-${suffix}`),
    projectFile: projectFile ?? null,
    globalFile: fs.existsSync(globalFile) ? globalFile : null,
    kitsChanged,
    environmentFiles,
    nativeArguments,
    networkAllow,
    baseKitDirectory: root,
    hostRpcAllow,
    hostRpcPolicySource,
    hostRpcHandlers,
    hostRpcHandlerCwd,
    sandboxName,
    baseKitVersion: JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version,
    baseKitFingerprint,
    fingerprint,
    stateFile: path.join(
      process.env.XDG_STATE_HOME || path.join(home, ".local", "state"),
      "sbx-pi",
      "sandboxes",
      `${defaultSandboxName}-env-${hash(JSON.stringify(environmentFiles)).slice(0, 12)}.json`,
    ),
  };
}

function configReport(config: ResolvedConfig): ConfigReport {
  return {
    projectDirectory: config.workspace,
    projectFile: config.projectFile,
    globalFile: config.globalFile,
    sandboxName: config.sandboxName,
    environmentFiles: config.environmentFiles,
    missingEnvironmentFiles: config.environmentFiles.filter((file) => !fs.existsSync(file)),
    overlayFile: environmentOverlayFile(config),
    sessionDirectory: config.sessionDirectory,
    nativeArguments: config.nativeArguments,
    baseKitDirectory: config.baseKitDirectory,
    baseKitVersion: config.baseKitVersion,
    networkAllow: config.networkAllow,
    hostRpcAllow: config.hostRpcAllow,
    hostRpcPolicySource: config.hostRpcPolicySource,
    hostRpcHandlers: config.hostRpcHandlers,
    hostRpcHandlerCwd: config.hostRpcHandlerCwd,
  };
}

function applied(config: ResolvedConfig): AppliedConfig | null {
  try {
    // Host-owned state written atomically by the record command below.
    return JSON.parse(fs.readFileSync(config.stateFile, "utf8")) as AppliedConfig;
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return null;
    }
    throw error;
  }
}

try {
  const [command, ...args] = process.argv.slice(2);
  if (command === "test-rpc") {
    if (args.length !== 1 || args[0] !== "git-commit") {
      throw new Error("Usage: sbx-pi test-rpc git-commit");
    }
    const file = globalConfigFile();
    const global = fs.existsSync(file) ? load(file, true) : {};
    const { hostRpcAllow, hostRpcHandlers, hostRpcHandlerCwd } = hostRpcConfig(global, file);
    const { testGitCommit } = await import("./host-rpc-test.mts");
    await testGitCommit(hostRpcAllow, hostRpcHandlers, hostRpcHandlerCwd);
  } else if (command === "sbxenv-create") {
    if (args.length) {
      throw new Error("Usage: sbx-pi sbxenv-create");
    }
    saveEnvironment(path.join(process.cwd(), "sbxenv.yaml"), undefined, path.basename(root), true);
  } else if (command === "alias-set") {
    createAlias(args);
  } else if (command === "credential-binding-check") {
    if (args.length) {
      throw new Error("credential-binding-check takes no arguments");
    }
    verifyCredentialBinding();
  } else if (["fields", "environment", "record", "compare", "forget"].includes(command)) {
    const config = JSON.parse(fs.readFileSync(args[0], "utf8")) as ResolvedConfig;
    if (command === "fields") {
      process.stdout.write(
        [
          config.workspace,
          config.sandboxName,
          config.hostRpcAllow,
          config.kitsChanged ? "1" : "0",
          config.sessionDirectory,
        ].join("\0") + "\0",
      );
    } else if (command === "environment") {
      for (const file of config.environmentFiles) {
        if (!fs.existsSync(file)) {
          throw new Error(
            `Environment file not found: ${file}. Use sbx-pi sbxenv-create to create sbxenv.yaml in the current directory.`,
          );
        }
      }
      const overlay = writeEnvironmentOverlay(config);
      process.stdout.write([...config.environmentFiles, overlay].join("\0") + "\0");
    } else if (command === "forget") {
      fs.rmSync(config.stateFile, { force: true });
    } else if (command === "record") {
      fs.mkdirSync(path.dirname(config.stateFile), { recursive: true, mode: 0o700 });
      const temporary = `${config.stateFile}.${randomUUID()}.tmp`;
      fs.writeFileSync(
        temporary,
        JSON.stringify({ ...config, appliedAt: new Date().toISOString() }, null, 2) + "\n",
        { mode: 0o600 },
      );
      fs.renameSync(temporary, config.stateFile);
    } else {
      const previous = applied(config);
      if (!previous || previous.baseKitFingerprint !== config.baseKitFingerprint) {
        throw new Error(
          "Existing sandbox authentication is old or unverified. Back up sandbox-local data and explicitly use --recreate with the deployed image; nothing was started or synchronized.",
        );
      }
      if (previous.fingerprint !== config.fingerprint) {
        throw new Error(
          "Pi kit or supplemental network settings changed; back up sandbox-local data and use --recreate to apply.",
        );
      }
    }
  } else {
    const config = resolve(args, command === "launch");
    if (command === "resolve" || command === "launch") {
      console.log(JSON.stringify(config, null, 2));
    } else if (command === "config-show") {
      console.log(JSON.stringify(configReport(config), null, 2));
    } else {
      throw new Error(`Unknown command: ${command}`);
    }
  }
} catch (error) {
  console.error(`sbx-pi: ${errorMessage(error)}`);
  process.exitCode = 2;
}
