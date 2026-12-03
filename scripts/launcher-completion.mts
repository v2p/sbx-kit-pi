#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse } from "smol-toml";
import { isObject } from "./runtime-validation.mts";

type Completion = [kind: "words" | "files", candidates: string[]];

function aliases(): string[] {
  try {
    const file = path.join(
      process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"),
      "sbx-pi",
      "global.toml",
    );
    const config = parse(fs.readFileSync(file, "utf8"));
    const table = config.kit_aliases;
    if (config.schema_version !== 1 || !isObject(table)) {
      return [];
    }
    return Object.keys(table).filter((name) => {
      const reference = table[name];
      return (
        /^[a-zA-Z0-9_-]+$/.test(name) &&
        typeof reference === "string" &&
        reference.trim() &&
        !reference.startsWith("@")
      );
    });
  } catch {
    // Missing or invalid personal configuration must not interrupt shell completion.
    return [];
  }
}

function complete(args: string[]): Completion {
  const current = args.at(-1) ?? "";
  const previous = args.slice(0, -1);
  let mode = "run";
  if (previous[0] === "completion") {
    return ["words", previous.length === 1 ? ["zsh"] : []];
  }
  if (previous[0] === "sbxenv-create") {
    return ["words", previous.length === 1 ? ["--help"] : []];
  }
  if (previous[0] === "test-rpc") {
    return ["words", previous.length === 1 ? ["git-commit"] : []];
  }
  if (previous[0] === "credential-sync") {
    return ["words", previous.length === 1 ? ["--enroll", "--help"] : []];
  }
  if (["config-show", "alias-set", "plan-show"].includes(previous[0])) {
    mode = previous.shift()!;
  }

  if (mode === "alias-set") {
    const positional = previous.filter((arg) => arg !== "--replace");
    if (positional.length > 2 || positional.some((arg) => arg.startsWith("--"))) {
      return ["words", []];
    }
    if (current.startsWith("-")) {
      return ["words", previous.includes("--replace") ? [] : ["--replace"]];
    }
    if (positional.length === 0) {
      return ["words", aliases()];
    }
    if (positional.length === 1) {
      return ["files", []];
    }
    return ["words", previous.includes("--replace") ? [] : ["--replace"]];
  }

  const options = ["--help", "--config", "--env", "--env-arg", "--env-args-file", "--allow-host"];
  if (mode === "run") {
    options.unshift("--kit", "--no-kits");
    options.push("--recreate", "--import-codex-auth");
  }
  for (let i = 0; i < previous.length; i++) {
    const option = previous[i];
    if (!options.includes(option)) {
      // Stop at the Pi passthrough boundary, including an explicit -- separator.
      return ["words", []];
    }
    if (
      ["--kit", "--config", "--env", "--env-arg", "--env-args-file", "--allow-host"].includes(
        option,
      )
    ) {
      if (i === previous.length - 1) {
        if (option === "--kit" && current.startsWith("@")) {
          return ["words", aliases().map((name) => `@${name}`)];
        }
        return [["--env-arg", "--allow-host"].includes(option) ? "words" : "files", []];
      }
      i++;
    }
  }
  return [
    "words",
    mode === "run" && previous.length === 0
      ? [
          "config-show",
          "sbxenv-create",
          "credential-sync",
          "alias-set",
          "plan-show",
          "completion",
          "test-rpc",
          ...options,
        ]
      : options,
  ];
}

const args = process.argv.slice(2);
const [kind, candidates] = complete(args);
const prefix = args.at(-1) ?? "";
// Only the kind marker and safe single-line words cross the shell protocol.
console.log([kind, ...candidates.filter((word) => word.startsWith(prefix))].join("\n"));
