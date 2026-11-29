import type { HandlerCommands } from "./host-rpc-handlers.mts";
import type { Method } from "./host-rpc-protocol.mts";

// Validated preferences; Docker remains responsible for native YAML settings.
export interface Preferences {
  schema_version: 1;
  network?: { allow: string[] };
  kit_aliases?: Record<string, string>;
  host_rpc?: { allow?: Method[]; handlers?: Partial<HandlerCommands> };
}

export interface ResolvedConfig {
  schemaVersion: 1;
  workspace: string;
  sessionDirectory: string;
  projectFile: string | null;
  globalFile: string | null;
  kitsChanged: boolean;
  environmentFiles: string[];
  nativeArguments: string[];
  networkAllow: string[];
  baseKitDirectory: string;
  hostRpcAllow: string;
  hostRpcPolicySource: string;
  hostRpcHandlers: HandlerCommands;
  hostRpcHandlerCwd: string;
  sandboxName: string | null;
  baseKitVersion: string;
  baseKitFingerprint: string;
  fingerprint: string;
  stateFile: string;
}

export interface AppliedConfig extends ResolvedConfig {
  appliedAt: string;
}

// Public launcher diagnostics, not Docker's merged configuration or runtime state.
export interface ConfigReport {
  projectDirectory: string;
  projectFile: string | null;
  globalFile: string | null;
  sandboxName: string | null;
  environmentFiles: string[];
  missingEnvironmentFiles: string[];
  overlayFile: string;
  sessionDirectory: string;
  nativeArguments: string[];
  baseKitDirectory: string;
  baseKitVersion: string;
  networkAllow: string[];
  hostRpcAllow: string;
  hostRpcPolicySource: string;
  hostRpcHandlers: HandlerCommands;
  hostRpcHandlerCwd: string;
}
