import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const runner = fileURLToPath(new URL("../scripts/credential-check", import.meta.url));
const privateOutput = "PRIVATE_NATIVE_OUTPUT_MUST_NOT_BE_PRINTED";
const ambient = "AMBIENT_SECRET_MUST_NOT_REACH_CHILDREN";

type State = {
  global?: number;
  all?: number;
  keyring?: "matching" | "unrelated";
  noService?: boolean;
  malformedBus?: boolean;
  malformedVersion?: boolean;
  failVersion?: boolean;
  failListing?: "global" | "all";
  unexpectedListing?: boolean;
  metadataFailure?: boolean;
  delayAll?: boolean;
  diskFallback?: boolean;
};
type Event = {
  tool: string;
  args: string[];
  ambient: boolean;
  preload: boolean;
  stdinEmpty: boolean;
};

function fixture(t: TestContext) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-credential-check-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const bin = path.join(directory, "bin");
  const home = path.join(directory, "home");
  const control = path.join(directory, "control.json");
  const trace = path.join(directory, "trace.jsonl");
  const guard = path.join(directory, "guard.mjs");
  const protectedFiles = [
    path.join(home, ".codex/auth.json"),
    path.join(home, ".pi/agent/auth.json"),
    path.join(directory, "state/sbx-pi/credentials/openai-codex/owner.json"),
    path.join(directory, "state/sbx-pi/credentials/openai-codex/metadata.json"),
  ];
  fs.mkdirSync(bin);
  for (const file of protectedFiles) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, "PRIVATE_AUTH_OR_STATE_MUST_NOT_BE_OPENED", { mode: 0o600 });
  }
  fs.writeFileSync(control, "{}");
  fs.writeFileSync(
    guard,
    `import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const files = ${JSON.stringify(protectedFiles)};
function protect(value) {
  if (typeof value === 'string' && files.includes(path.resolve(value))) process.exit(97);
}
for (const name of ['openSync', 'readFileSync', 'writeFileSync', 'unlinkSync']) {
  const original = fs[name];
  fs[name] = function(...args) { protect(args[0]); return original.apply(this, args); };
}
for (const name of ['open', 'readFile', 'writeFile', 'unlink']) {
  const original = fs.promises[name];
  fs.promises[name] = function(...args) { protect(args[0]); return original.apply(this, args); };
}
syncBuiltinESMExports();
`,
  );
  const executable = String.raw`#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const state = JSON.parse(fs.readFileSync(${JSON.stringify(control)}, 'utf8'));
const tool = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ tool, args,
  ambient: Object.values(process.env).some(value => value.includes(${JSON.stringify(ambient)})),
  preload: process.env.NODE_OPTIONS !== undefined, stdinEmpty: stdin === '' }) + '\n');
function fail() { console.log('openai-codex'); console.error(${JSON.stringify(privateOutput)}); process.exit(1); }
if (tool === 'sbx') {
  if (state.diskFallback) console.error('No keychain: credentials stored on disk ' + ${JSON.stringify(privateOutput)});
  if (JSON.stringify(args) === JSON.stringify(['--version'])) {
    if (state.failVersion) fail();
    console.log(state.malformedVersion ? ${JSON.stringify(privateOutput)} : 'sbx version v0.55.0 public-commit (build 1)');
  } else {
    if (args[0] !== '--no-input' || args[1] !== 'secret' || args[2] !== 'ls' || !args.includes('--quiet') || args[args.indexOf('--service') + 1] !== 'openai-codex') process.exit(91);
    const scope = args.includes('--global') ? 'global' : 'all';
    if (scope === state.failListing) fail();
    const count = scope === 'global' ? (state.global || 0) : (state.all || 0);
    if (scope === 'all' && state.delayAll) setTimeout(() => console.log(''), 5000);
    else if (count) console.log(Array(count).fill('openai-codex').join('\n'));
    if (state.unexpectedListing) console.log(${JSON.stringify(privateOutput)});
  }
} else if (tool === 'busctl') {
  if (args.includes('NameHasOwner')) {
    console.log(state.malformedBus ? ${JSON.stringify(privateOutput)} : state.noService ? 'b false' : 'b true');
  } else {
    if (args[2] !== 'get-property') process.exit(92);
    const prop = args.at(-1);
    if (state.metadataFailure) fail();
    if (prop === 'Collections') console.log('ao 1 "/org/freedesktop/secrets/collection/login"');
    else if (prop === 'Items') console.log(state.keyring ? 'ao 1 "/org/freedesktop/secrets/collection/login/1"' : 'ao 0');
    else if (prop === 'Attributes') console.log('a{ss} 2 "account" "' + (state.keyring === 'matching' ? 'global:openai-codex' : 'unrelated-service') + '" "private" "' + ${JSON.stringify(privateOutput)} + '"');
    else if (prop === 'Label') console.log('s "' + ${JSON.stringify(privateOutput)} + '"');
    else process.exit(93);
  }
} else process.exit(94);
`;
  for (const command of ["sbx", "busctl"]) {
    fs.writeFileSync(path.join(bin, command), executable, { mode: 0o700 });
  }
  const env = {
    PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: home,
    CODEX_HOME: path.join(home, ".codex"),
    XDG_STATE_HOME: path.join(directory, "state"),
    XDG_CONFIG_HOME: path.join(directory, "config"),
    NODE_OPTIONS: `--import=${guard}`,
    OPENAI_API_KEY: ambient,
    ARBITRARY_SECRET: ambient,
  };
  const configure = (state: State) => {
    fs.writeFileSync(control, JSON.stringify(state));
    fs.rmSync(trace, { force: true });
  };
  const events = (): Event[] =>
    fs.existsSync(trace)
      ? fs
          .readFileSync(trace, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  const check = (output: string) => {
    assert.equal(output.includes(privateOutput), false);
    assert.equal(output.includes(ambient), false);
    for (const event of events()) {
      assert.equal(event.ambient, false);
      assert.equal(event.preload, false);
      assert.equal(event.stdinEmpty, true);
      if (event.tool === "sbx") {
        assert.ok(
          event.args[0] === "--version" ||
            (event.args[1] === "secret" &&
              event.args[2] === "ls" &&
              event.args.includes("--quiet")),
        );
      } else {
        assert.ok(
          event.args.includes("NameHasOwner") ||
            ["Collections", "Items", "Attributes", "Label"].includes(event.args.at(-1)!),
        );
      }
    }
    for (const file of protectedFiles) {
      assert.equal(fs.readFileSync(file, "utf8"), "PRIVATE_AUTH_OR_STATE_MUST_NOT_BE_OPENED");
    }
    assert.equal(fs.existsSync(path.join(directory, "config")), false);
    assert.equal(
      fs.existsSync(path.join(directory, "state/sbx-pi/credentials/openai-codex/sync.lock")),
      false,
    );
  };
  const run = (args: string[] = []) =>
    spawnSync(runner, args, { env, cwd: directory, encoding: "utf8", timeout: 15_000 });
  return { directory, env, configure, events, check, run };
}

test("read-only host check reports consistent absent/existing entries without opening auth or ownership state", (t) => {
  for (const state of [{}, { global: 1, all: 1, keyring: "matching" }] as State[]) {
    const f = fixture(t);
    f.configure(state);
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.service, "openai-codex");
    assert.equal(report.nativeVersion, "0.55.0");
    assert.equal(report.secretService, "running");
    assert.deepEqual(report.global, { status: "ok", count: state.global ?? 0 });
    assert.deepEqual(report.all, { status: "ok", count: state.all ?? 0 });
    assert.equal(report.scopeCheck, "no-visible-override");
    assert.equal(report.keyringMetadata, state.keyring ? "identified" : "not-identified");
    assert.equal(report.keyringMetadataDiagnostic, null);
    assert.equal(report.observationsConsistent, true);
    assert.equal(report.diskFallbackReported, false);
    assert.match(report.limitations.join(" "), /not enrollment approval/);
    assert.match(
      report.limitations.join(" "),
      /ownership state and mount placement were not inspected/,
    );
    assert.match(report.limitations.join(" "), /does not trace Docker/);
    f.check(result.stdout + result.stderr);
    assert.equal(f.events().filter((event) => event.tool === "sbx").length, 3);
  }
});

test("host check fails closed on unknown reads, overrides and inconclusive storage metadata", async (t) => {
  for (const [name, state] of [
    ["all-read-error", { global: 1, all: 1, keyring: "matching", failListing: "all" }],
    ["global-read-error", { global: 1, all: 1, keyring: "matching", failListing: "global" }],
    ["visible-override", { global: 1, all: 2, keyring: "matching" }],
    ["ambiguous-global", { global: 2, all: 2, keyring: "matching" }],
    ["unexpected-listing", { unexpectedListing: true }],
    ["missing-service", { noService: true }],
    ["malformed-service", { malformedBus: true }],
    ["metadata-failure", { metadataFailure: true }],
    ["unidentified-record", { global: 1, all: 1, keyring: "unrelated" }],
    ["orphaned-record", { keyring: "matching" }],
    ["reported-fallback", { global: 1, all: 1, keyring: "matching", diskFallback: true }],
    ["malformed-version", { malformedVersion: true }],
    ["version-failure", { failVersion: true }],
  ] as [string, State][]) {
    await t.test(name, (t) => {
      const f = fixture(t);
      f.configure(state);
      const result = f.run();
      assert.equal(result.status, 1, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.equal(report.observationsConsistent, false);
      assert.equal(report.diskFallbackReported, Boolean(state.diskFallback));
      if (state.failListing) {
        assert.deepEqual(report[state.failListing], { status: "unavailable", count: null });
        assert.equal(report.scopeCheck, "inconclusive");
      }
      if (state.noService || state.malformedBus) {
        assert.equal(report.keyringMetadata, "not-checked");
        assert.equal(
          f.events().some((event) => event.args[2] === "get-property"),
          false,
        );
      }
      if (state.metadataFailure) {
        assert.equal(report.keyringMetadata, "inconclusive");
        assert.equal(
          report.keyringMetadataDiagnostic,
          "Service.Collections: busctl failed (exit 1; error body withheld)",
        );
      } else {
        assert.equal(report.keyringMetadataDiagnostic, null);
      }
      if (name === "visible-override" || name === "ambiguous-global") {
        assert.equal(report.scopeCheck, "refused");
      }
      f.check(result.stdout + result.stderr);
      assert.equal(
        f.events().filter((event) => event.tool === "sbx").length,
        3,
        "no command is retried",
      );
    });
  }
});

test("host check help and invalid flags invoke no native command or auth/configuration access", (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.directory, "sbx-pi.toml"), "invalid");
  for (const args of [
    ["--help"],
    ["-h"],
    ["--enroll"],
    ["--force"],
    ["--sandbox", "unrelated"],
    ["--help", "--enroll"],
  ]) {
    const result = f.run(args);
    assert.equal(result.status, args.length === 1 && ["--help", "-h"].includes(args[0]) ? 0 : 2);
    assert.match(result.stdout + result.stderr, /Usage:.*credential-check/);
    f.check(result.stdout + result.stderr);
  }
  assert.deepEqual(f.events(), []);
});

test("interrupting the read-only check terminates the native command without enrollment or cleanup", async (t) => {
  const f = fixture(t);
  f.configure({ delayAll: true });
  const child = spawn(runner, [], {
    env: f.env,
    cwd: f.directory,
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    if (child.exitCode === null) {
      child.kill("SIGKILL");
    }
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  const done = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  const deadline = Date.now() + 10_000;
  while (
    !f
      .events()
      .some(
        (event) =>
          event.tool === "sbx" && event.args[1] === "secret" && !event.args.includes("--global"),
      )
  ) {
    assert.ok(Date.now() < deadline);
    await delay(20);
  }
  child.kill("SIGTERM");
  assert.equal(await done, 1);
  assert.match(output, /Host credential check interrupted; no changes requested/);
  assert.equal(f.events().filter((event) => event.tool === "sbx").length, 3);
  f.check(output);
});
