import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import * as YAML from "yaml";
import { loadSkillsFromDir } from "@earendil-works/pi-coding-agent";
import tokenUsage from "../extensions/token-usage.ts";
import { extensionHarness } from "./helpers/extension-harness.mts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dockerfile = fs.readFileSync(path.join(root, "Dockerfile"), "utf8");
const packageMetadata = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as {
  version: string;
  devDependencies: Record<string, string>;
  overrides: Record<string, string>;
};
const runtimeMetadata = JSON.parse(
  fs.readFileSync(path.join(root, "runtime/package.json"), "utf8"),
);
const spec = YAML.parse(fs.readFileSync(path.join(root, "sbx-kit-pi.yaml"), "utf8"));

function capability(name: string) {
  const entries = spec.capabilities.filter(
    (entry: { type: string }) => entry.type === `com.docker.sandbox/${name}@1`,
  );
  assert.equal(entries.length, 1, `the kit should declare one ${name} capability`);
  return entries[0];
}

test("uses a v3 workload rather than the legacy descriptor path", () => {
  // sbx treats spec.yaml as a legacy artifact, even with schemaVersion: "3".
  assert.equal(fs.existsSync(path.join(root, "spec.yaml")), false);
  assert.equal(spec.schemaVersion, "3");
  assert.equal(spec.kind, "workload");
  assert.equal(capability("sbx").config, undefined);
});

test("keeps Pi and its security overrides aligned between tests and the image", () => {
  const imageVersion = dockerfile.match(/^ARG PI_AGENT_VERSION=(.+)$/m)?.[1];
  assert.equal(imageVersion, packageMetadata.devDependencies["@earendil-works/pi-coding-agent"]);
  assert.equal(imageVersion, runtimeMetadata.dependencies["@earendil-works/pi-coding-agent"]);
  assert.deepEqual(runtimeMetadata.overrides, packageMetadata.overrides);
});

test("Pi's runtime uses patched dependencies for process spawning, MCP, model globs, and HTTP", () => {
  const result = spawnSync(
    process.execPath,
    [path.join(root, "scripts/check-pi-runtime.mts"), root],
    {
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  assert.equal(result.status, 0, `${result.error ?? ""}\n${result.stderr}`);
  assert.match(result.stdout, /Pi runtime:.*OK/);
});

test("reports detailed usage after each interactive LLM turn", () => {
  const { handlers } = extensionHarness(tokenUsage);
  const turnEnd = handlers.turn_end;
  assert.equal(typeof turnEnd, "function");

  const notifications: { message: string; type: string }[] = [];
  const event = {
    message: {
      role: "assistant",
      usage: {
        input: 2100,
        output: 1402,
        cacheRead: 36147,
        cacheWrite: 0,
        reasoning: 920,
        totalTokens: 39649,
      },
    },
  };
  turnEnd(event, {
    mode: "tui",
    ui: { notify: (message: string, type: string) => notifications.push({ message, type }) },
  });
  turnEnd(event, {
    mode: "json",
    ui: { notify: (message: string, type: string) => notifications.push({ message, type }) },
  });

  assert.deepEqual(notifications, [
    {
      message:
        "tokens · prompt 38,247 (new 2,100, cached 36,147) · output 1,402 (reasoning 920) · total 39,649",
      type: "info",
    },
  ]);
});

test("routes user-requested commits to the bundled skill and host RPC tool", () => {
  const context = capability("agent-context").config.content;
  assert.match(context, /host-git-commit/);
  assert.match(context, /host_git_commit/);
});

test("the host commit skill is discoverable when distributed independently", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-pi-skill-"));
  try {
    const skillDirectory = path.join(directory, "host-git-commit");
    fs.cpSync(path.join(root, "skills/host-git-commit"), skillDirectory, { recursive: true });
    const result = loadSkillsFromDir({ dir: directory, source: "path" });
    assert.deepEqual(result.diagnostics, []);
    assert.equal(result.skills.length, 1);
    const [skill] = result.skills;
    assert.equal(skill.name, path.basename(skillDirectory));
    assert.equal(skill.filePath, path.join(skillDirectory, "SKILL.md"));
    assert.equal(skill.disableModelInvocation, false);
    assert.match(skill.description, /commit/i);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("keeps the network allowlist minimal and explicit", () => {
  assert.deepEqual(capability("network-policy").config, {
    runtime: { allow: ["chatgpt.com"] },
  });
});

test("uses Docker bearer injection without guest credential rendering or OAuth refresh", () => {
  assert.deepEqual(capability("credential").config, {
    service: "openai-codex",
    phase: "runtime",
    apiKey: {
      name: "SBX_PI_CODEX_SENTINEL",
      proxyManaged: true,
      inject: [{ domain: "chatgpt.com", header: "Authorization", format: "Bearer %s" }],
    },
  });
});

test("uses the kit semver for the custom image with no runtime setup install step", () => {
  assert.equal(
    spec.build.trim(),
    `FROM docker.io/vposvistelik/sbx-kit-pi:${packageMetadata.version}`,
  );
  assert.equal(
    spec.capabilities.some(
      (entry: { type: string }) => entry.type === "com.docker.sandbox/lifecycle@1",
    ),
    false,
  );
  assert.equal(spec.setup, undefined);
});

test("shell scripts have valid Bash syntax", () => {
  for (const script of ["run", "check", "container-entrypoint", "node-environment"]) {
    const syntax = spawnSync("bash", ["-n", path.join(root, "scripts", script)], {
      encoding: "utf8",
    });
    assert.equal(syntax.status, 0, `${script}: ${syntax.stderr}`);
  }
});

test("launcher help works without dependencies, configuration, or Docker", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-pi-help-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const args of [
    ["--help"],
    ["-h"],
    ["plan-show", "--help"],
    ["config-show", "--help"],
    ["sbxenv-create", "--help"],
    ["credential-sync", "--help"],
    ["alias-set", "--help"],
    ["test-rpc", "--help"],
    ["test-rpc", "git-commit", "--help"],
  ]) {
    const result = spawnSync("/bin/bash", [path.join(root, "scripts/run"), ...args], {
      encoding: "utf8",
      cwd: home,
      env: { HOME: home, PATH: path.join(home, "bin") },
    });
    assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
    assert.match(result.stdout, /Usage: sbx-pi/);
    if (args.length === 1) {
      assert.match(result.stdout, /--recreate[^\n]*discard sandbox-local changes/);
    }
    assert.equal(result.stderr, "");
  }
  assert.deepEqual(fs.readdirSync(home), []);
});
