import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { syncCodexCredential } from "../scripts/codex-credential-sync.mts";
import { credentialCommand } from "../scripts/host-credential-command.mts";
import { codexCredentialMetadata } from "../scripts/codex-credential-metadata.mts";

const root = fileURLToPath(new URL("../", import.meta.url));
const sync = path.join(root, "scripts/codex-credential-sync.mts");
const ambient = "AMBIENT_SECRET_MUST_NOT_REACH_CHILDREN";
const refresh = "REFRESH_MUST_NOT_LEAVE_CODEX_FILE";
const privateError = "PRIVATE_NATIVE_OUTPUT_MUST_NOT_BE_PRINTED";

function login(
  account = "account-one",
  expires = Math.floor(Date.now() / 1000) + 3600,
  sequence = 1,
) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return {
    auth_mode: "chatgpt",
    tokens: {
      access_token: `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ exp: expires, "https://api.openai.com/auth": { chatgpt_account_id: account }, sequence })}.synthetic-signature`,
      account_id: account,
    },
  };
}

type NativeState = {
  present?: boolean;
  noService?: boolean;
  overrides?: string[];
  mode?: string;
  delayMs?: number;
  nextSource?: object;
  generation?: number;
};

type Event = {
  tool: string;
  args: string[];
  ambient: boolean;
  kind?: string;
  sequence?: number;
  stdinCorrect?: boolean;
};

function fixture(t: TestContext) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-codex-sync-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const home = path.join(directory, "home");
  const bin = path.join(directory, "bin");
  const codex = path.join(home, ".codex");
  const stateHome = path.join(directory, "state");
  const stateDirectory = path.join(stateHome, "sbx-pi/credentials/openai-codex");
  const source = path.join(codex, "auth.json");
  const metadata = path.join(stateDirectory, "metadata.json");
  const owner = path.join(stateDirectory, "owner.json");
  const control = path.join(directory, "native.json");
  const trace = path.join(directory, "trace.jsonl");
  for (const dir of [codex, bin]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const saveSource = (value: unknown) =>
    fs.writeFileSync(source, JSON.stringify(value) + "\n", { mode: 0o600 });
  saveSource(login());
  fs.writeFileSync(control, "{}");
  const executable = String.raw`#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const file = ${JSON.stringify(control)};
const trace = ${JSON.stringify(trace)};
const source = ${JSON.stringify(source)};
const state = JSON.parse(fs.readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
const tool = path.basename(process.argv[1]);
const event = { tool, args, ambient: Object.values(process.env).some(value => value.includes(${JSON.stringify(ambient)})) };
fs.appendFileSync(trace, JSON.stringify(event) + '\n');
function save() { fs.writeFileSync(file, JSON.stringify(state)); }
async function main() {
  if (tool === 'busctl') {
    if (args.includes('NameHasOwner')) return console.log(state.noService ? 'b false' : 'b true');
    // No item enumeration, metadata inspection, unlocking or secret retrieval.
    process.exit(91);
  }
  if (tool !== 'sbx' || args[0] !== '--no-input') process.exit(93);
  if (args[1] !== 'secret') process.exit(94);
  if (args[2] === 'ls') {
    if (!args.includes('--quiet') || args[args.indexOf('--service') + 1] !== 'openai-codex') process.exit(95);
    if ((state.mode === 'all-read-error' && !args.includes('--global')) ||
        (state.mode === 'global-read-error' && args.includes('--global'))) {
      console.log('openai-codex'); console.error(${JSON.stringify(privateError)}); process.exit(1);
    }
    if (state.mode === 'listing-fallback') console.error('No keychain: credentials stored on disk');
    if (state.mode === 'wrong-name') return console.log('unexpected-service');
    if (state.mode === 'duplicate') return console.log('openai-codex\nopenai-codex');
    if (state.present) console.log('openai-codex');
    if (state.mode === 'override' && !args.includes('--global')) console.log('openai-codex');
    if (!args.includes('--global')) for (const name of state.overrides || []) console.log(name);
    return;
  }
  if (args[2] !== 'set' || args[3] !== 'openai-codex' || args.includes('--sandbox') || args.includes('--token')) process.exit(96);
  if (Boolean(state.present) !== args.includes('--force')) process.exit(97);
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const tokens = JSON.parse(fs.readFileSync(source, 'utf8')).tokens;
  const claims = JSON.parse(Buffer.from(input.trim().split('.')[1], 'base64url').toString());
  fs.appendFileSync(trace, JSON.stringify({ ...event, kind: 'set', sequence: claims.sequence, stdinCorrect: input === tokens.access_token + '\n' && !input.includes(${JSON.stringify(refresh)}) }) + '\n');
  fs.writeFileSync(${JSON.stringify(path.join(directory, "setting"))}, 'yes');
  if (state.mode === 'replace-lock') {
    const lock = ${JSON.stringify(path.join(stateDirectory, "sync.lock"))};
    fs.rmSync(lock);
    fs.writeFileSync(lock, 'replacement lock\n', { mode: 0o600 });
  }
  if (state.delayMs) await new Promise(resolve => setTimeout(resolve, state.delayMs));
  if (state.mode === 'deny') { console.error(input + ${JSON.stringify(privateError)}); process.exit(1); }
  state.present = state.mode !== 'no-record';
  if (state.mode?.startsWith('post-')) state.mode = state.mode.slice(5);
  state.generation = claims.sequence;
  if (state.mode === 'metadata-obstruction') fs.mkdirSync(${JSON.stringify(metadata)});
  if (state.nextSource) {
    fs.writeFileSync(source, JSON.stringify(state.nextSource));
    delete state.nextSource;
  }
  save();
  // Even successful output is deliberately hostile; it must not be forwarded.
  console.log(input + ${JSON.stringify(privateError)});
  if (state.mode === 'fallback') console.error('No keychain: credentials stored on disk');
}
main().catch(() => { console.error(${JSON.stringify(privateError)}); process.exit(99); });
`;
  for (const command of ["sbx", "busctl"]) {
    fs.writeFileSync(path.join(bin, command), executable, { mode: 0o700 });
  }
  const env = {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    HOME: home,
    XDG_STATE_HOME: stateHome,
    XDG_CONFIG_HOME: path.join(directory, "config"),
    OPENAI_API_KEY: ambient,
    ANTHROPIC_API_KEY: ambient,
    ARBITRARY_SECRET: ambient,
    SBX_PI_HOST_RPC_ALLOW: "invalid-project-independent-value",
  };
  const run = (args: string[] = [], extra: NodeJS.ProcessEnv = {}) =>
    spawnSync(path.join(root, "scripts/run"), ["credential-sync", ...args], {
      cwd: directory,
      env: { ...env, ...extra },
      encoding: "utf8",
      timeout: 15_000,
    });
  const native = (): NativeState => JSON.parse(fs.readFileSync(control, "utf8"));
  const configure = (value: NativeState) =>
    fs.writeFileSync(control, JSON.stringify({ ...native(), ...value }));
  const events = (): Event[] =>
    fs.existsSync(trace)
      ? fs
          .readFileSync(trace, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Event)
      : [];
  const checkOutput = (result: { stdout: string; stderr: string }) => {
    const output = result.stdout + result.stderr;
    for (const marker of [
      ambient,
      refresh,
      privateError,
      login().tokens.access_token,
      "synthetic-signature",
    ]) {
      assert.equal(output.includes(marker), false, "private values absent from diagnostics");
    }
    assert.ok(
      events().every((event) => !event.ambient),
      "native commands receive a credential-free environment",
    );
  };
  const enroll = () => {
    const result = run(["--enroll"]);
    assert.equal(result.status, 0, result.stderr);
    checkOutput(result);
  };
  return {
    directory,
    home,
    bin,
    source,
    metadata,
    owner,
    stateDirectory,
    env,
    run,
    native,
    configure,
    events,
    saveSource,
    enroll,
    checkOutput,
  };
}

test("host sync enrolls only the access token through stdin, publishes minimal metadata, and preserves Codex", (t) => {
  const f = fixture(t);
  const source = fs.readFileSync(f.source);
  const stat = fs.statSync(f.source);
  f.enroll();
  assert.deepEqual(fs.readFileSync(f.source), source);
  assert.equal(fs.statSync(f.source).mtimeMs, stat.mtimeMs);
  assert.equal(fs.statSync(f.source).mode, stat.mode);
  const expected = JSON.parse(source.toString());
  const claims = JSON.parse(
    Buffer.from(expected.tokens.access_token.split(".")[1], "base64url").toString(),
  );
  assert.deepEqual(JSON.parse(fs.readFileSync(f.metadata, "utf8")), {
    schemaVersion: 1,
    accountId: "account-one",
    expiresAt: claims.exp * 1000,
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(f.owner, "utf8")), {
    schemaVersion: 1,
    accountId: "account-one",
    status: "ready",
  });
  for (const file of [f.owner, f.metadata]) {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  assert.equal(fs.statSync(f.stateDirectory).mode & 0o777, 0o700);
  assert.equal(fs.existsSync(path.join(f.stateDirectory, "sync.lock")), false);
  assert.deepEqual(fs.readdirSync(f.stateDirectory).sort(), ["metadata.json", "owner.json"]);
  const writes = f.events().filter((event) => event.kind === "set");
  assert.equal(writes.length, 1);
  assert.equal(writes[0].stdinCorrect, true);
  assert.deepEqual(writes[0].args, ["--no-input", "secret", "set", "openai-codex"]);
  assert.ok(
    f
      .events()
      .filter((event) => event.tool === "busctl")
      .every((event) => event.args.includes("NameHasOwner")),
    "no keyring items are inspected before or after enrollment",
  );
  assert.equal(fs.existsSync(path.join(f.directory, "sbxenv.yaml")), false);
  assert.equal(fs.existsSync(path.join(f.home, ".pi")), false);
  assert.equal(fs.existsSync(path.join(f.home, "pi-sessions-backup")), false);
});

test("owned same-account snapshots rotate globally, without refresh-token access or project configuration", (t) => {
  const f = fixture(t);
  f.saveSource({ ...login(), tokens: { ...login().tokens, refresh_token: refresh } });
  f.enroll();
  const next = login("account-one", Math.floor(Date.now() / 1000) + 7200, 2);
  delete (next.tokens as Partial<typeof next.tokens>).account_id;
  f.saveSource(next);
  fs.writeFileSync(path.join(f.directory, "sbx-pi.toml"), "not valid TOML");
  fs.writeFileSync(path.join(f.directory, "sbxenv.yaml"), "not valid YAML");
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  f.checkOutput(result);
  assert.equal(f.native().generation, 2);
  assert.deepEqual(
    f
      .events()
      .filter((event) => event.kind === "set")
      .map((event) => event.args),
    [
      ["--no-input", "secret", "set", "openai-codex"],
      ["--no-input", "secret", "set", "openai-codex", "--force"],
    ],
  );
  assert.ok(
    f
      .events()
      .filter((event) => event.kind === "set")
      .every((event) => event.stdinCorrect),
  );
  assert.equal(fs.readFileSync(f.source, "utf8"), JSON.stringify(next) + "\n");
});

test("invalid, expired, missing and conflicting source data leave a working secret/metadata unchanged", (t) => {
  const f = fixture(t);
  f.enroll();
  const metadata = fs.readFileSync(f.metadata);
  const owner = fs.readFileSync(f.owner);
  const native = f.native();
  const exp = Math.floor(Date.now() / 1000);
  const malformedClaims = (claims: unknown) => ({
    tokens: {
      access_token: `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`,
    },
  });
  for (const value of [
    null,
    [],
    {},
    { auth_mode: "apikey", tokens: login().tokens },
    { tokens: {} },
    { tokens: { access_token: "not-a-token" } },
    { tokens: { access_token: "header.invalid.signature" } },
    { tokens: { access_token: "header.payload." } },
    { tokens: { ...login().tokens, account_id: "different-account" } },
    login("invalid/account"),
    login("account-one", exp - 1),
    login("account-one", exp + 30),
    login("account-one", exp + 3600.5),
    login("account-one", Number.MAX_SAFE_INTEGER),
    malformedClaims({}),
    malformedClaims([]),
    malformedClaims({ exp: "123" }),
  ]) {
    f.saveSource(value);
    const source = fs.readFileSync(f.source);
    const result = f.run();
    assert.equal(result.status, 1, result.stdout);
    f.checkOutput(result);
    assert.deepEqual(fs.readFileSync(f.source), source);
    assert.deepEqual(fs.readFileSync(f.metadata), metadata);
    assert.deepEqual(fs.readFileSync(f.owner), owner);
    assert.deepEqual(f.native(), native);
  }
  fs.rmSync(f.source);
  assert.equal(f.run().status, 1);
  fs.mkdirSync(f.source);
  assert.equal(f.run().status, 1);
  fs.rmdirSync(f.source);
  fs.writeFileSync(f.source, `{ "private": "${privateError}"`);
  const result = f.run();
  assert.equal(result.status, 1);
  f.checkOutput(result);
  assert.equal(f.events().filter((event) => event.kind === "set").length, 1);
  assert.deepEqual(fs.readFileSync(f.metadata), metadata);
});

test("initial consent, global ownership, scoped overrides and account switching are separate refusal gates", async (t) => {
  for (const scenario of [
    "no-consent",
    "unowned",
    "override",
    "no-service",
    "missing-owned",
    "account-switch",
    "pending",
    "bad-owner",
  ] as const) {
    await t.test(scenario, (t) => {
      const f = fixture(t);
      if (["missing-owned", "account-switch", "pending", "bad-owner"].includes(scenario)) {
        f.enroll();
      }
      const before = f.events().filter((event) => event.kind === "set").length;
      if (scenario === "unowned") {
        f.configure({ present: true });
      }
      if (scenario === "override") {
        f.configure({ overrides: ["sandbox:another/openai-codex"] });
      }
      if (scenario === "no-service") {
        f.configure({ noService: true });
      }
      if (scenario === "missing-owned") {
        f.configure({ present: false });
      }
      if (scenario === "account-switch") {
        f.saveSource(login("account-two"));
      }
      if (scenario === "pending") {
        fs.writeFileSync(
          f.owner,
          JSON.stringify({ schemaVersion: 1, accountId: "account-one", status: "pending" }),
        );
      }
      if (scenario === "bad-owner") {
        fs.writeFileSync(
          f.owner,
          JSON.stringify({
            schemaVersion: 1,
            accountId: "account-one",
            status: "ready",
            extra: privateError,
          }),
        );
      }
      const native = f.native();
      const result = f.run(
        ["no-consent", "missing-owned", "account-switch", "pending", "bad-owner"].includes(scenario)
          ? []
          : ["--enroll"],
      );
      assert.equal(result.status, 1, result.stdout);
      f.checkOutput(result);
      assert.equal(f.events().filter((event) => event.kind === "set").length, before);
      assert.deepEqual(f.native(), native);
      const expected = {
        "no-consent": /Initial enrollment requires explicit approval/,
        unowned: /ownership\/existence does not match/,
        override: /Scoped service overrides/,
        "no-service": /running host Secret Service is required/,
        "missing-owned": /ownership\/existence does not match/,
        "account-switch": /Account switch refused/,
        pending: /uncertain outcome/,
        "bad-owner": /ownership state is invalid/,
      };
      assert.match(result.stderr, expected[scenario]);
    });
  }
});

test("failed, unexpected and disk-fallback listings refuse enrollment and updates before mutation", (t) => {
  for (const mode of [
    "global-read-error",
    "all-read-error",
    "wrong-name",
    "duplicate",
    "listing-fallback",
  ]) {
    for (const enrolled of [false, true]) {
      const f = fixture(t);
      if (enrolled) {
        f.enroll();
      }
      const before = f.events().filter((event) => event.kind === "set").length;
      const source = fs.readFileSync(f.source);
      const owner = enrolled ? fs.readFileSync(f.owner) : undefined;
      const metadata = enrolled ? fs.readFileSync(f.metadata) : undefined;
      f.configure({ mode });
      const native = f.native();
      const result = f.run(enrolled ? [] : ["--enroll"]);
      assert.equal(result.status, 1);
      assert.match(
        result.stderr,
        mode.endsWith("read-error")
          ? /Host credential command failed; output withheld/
          : mode === "listing-fallback"
            ? /Docker reported disk fallback/
            : /Scoped service overrides or ambiguous secret listings/,
      );
      assert.equal(result.stderr.includes("global secret may have changed"), false);
      f.checkOutput(result);
      assert.equal(f.events().filter((event) => event.kind === "set").length, before);
      assert.deepEqual(f.native(), native);
      assert.deepEqual(fs.readFileSync(f.source), source);
      if (enrolled) {
        assert.deepEqual(fs.readFileSync(f.owner), owner);
        assert.deepEqual(fs.readFileSync(f.metadata), metadata);
      } else {
        assert.equal(fs.existsSync(f.owner), false);
        assert.equal(fs.existsSync(f.metadata), false);
      }
    }
  }
});

test("native denial, fallback and post-write verification failures publish no metadata and are never retried automatically", async (t) => {
  for (const mode of [
    "deny",
    "fallback",
    "no-record",
    "post-global-read-error",
    "post-all-read-error",
    "post-wrong-name",
    "post-duplicate",
    "post-override",
    "post-listing-fallback",
  ]) {
    for (const enrolled of [false, true]) {
      await t.test(`${mode}/${enrolled ? "update" : "enroll"}`, (t) => {
        const f = fixture(t);
        if (enrolled) {
          f.enroll();
        }
        const before = f.events().filter((event) => event.kind === "set").length;
        f.configure({ mode });
        const result = f.run(enrolled ? [] : ["--enroll"]);
        assert.equal(result.status, 1, result.stdout);
        assert.match(result.stderr, /global secret may have changed/);
        if (mode === "no-record") {
          assert.match(result.stderr, /not identified in Docker's secret listing/);
        } else if (mode.endsWith("read-error")) {
          assert.match(result.stderr, /Host credential command failed; output withheld/);
        } else if (mode === "fallback" || mode === "post-listing-fallback") {
          assert.match(result.stderr, /Docker reported disk fallback/);
        } else if (mode !== "deny") {
          assert.match(result.stderr, /Scoped service overrides or ambiguous secret listings/);
        }
        f.checkOutput(result);
        assert.equal(fs.existsSync(f.metadata), false);
        assert.equal(JSON.parse(fs.readFileSync(f.owner, "utf8")).status, "pending");
        const second = f.run(enrolled ? [] : ["--enroll"]);
        assert.equal(second.status, 1);
        assert.match(second.stderr, /uncertain outcome/);
        assert.equal(f.events().filter((event) => event.kind === "set").length, before + 1);
        assert.equal(fs.existsSync(path.join(f.stateDirectory, "sync.lock")), false);
        assert.ok(
          f
            .events()
            .filter((event) => event.tool === "sbx")
            .every((event) => event.args[2] !== "rm"),
          "no automatic secret cleanup or rollback",
        );
      });
    }
  }
});

test("parallel syncs serialize the source read, native update, and matching metadata publication", async (t) => {
  const f = fixture(t);
  f.enroll();
  f.configure({
    delayMs: 350,
    nextSource: login("account-one", Math.floor(Date.now() / 1000) + 7200, 2),
  });
  fs.rmSync(path.join(f.directory, "setting"));
  const start = () => {
    const child = spawn(process.execPath, [sync], {
      env: f.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const done = new Promise<void>((resolve, reject) => {
      let output = "";
      child.stdout.on("data", (chunk) => {
        output += chunk;
      });
      child.stderr.on("data", (chunk) => {
        output += chunk;
      });
      child.once("error", reject);
      child.once("close", (code) => (code === 0 ? resolve() : reject(new Error(output))));
    });
    t.after(() => {
      if (child.exitCode === null) {
        child.kill("SIGKILL");
      }
    });
    return done;
  };
  const first = start();
  const deadline = Date.now() + 10_000;
  while (!fs.existsSync(path.join(f.directory, "setting"))) {
    assert.ok(Date.now() < deadline, "first sync reached the native update");
    await delay(20);
  }
  await Promise.all([first, start()]);
  assert.deepEqual(
    f
      .events()
      .filter((event) => event.kind === "set")
      .map((event) => event.sequence),
    [1, 1, 2],
  );
  assert.equal(f.native().generation, 2);
  const source = JSON.parse(fs.readFileSync(f.source, "utf8"));
  const claims = JSON.parse(
    Buffer.from(source.tokens.access_token.split(".")[1], "base64url").toString(),
  );
  assert.equal(JSON.parse(fs.readFileSync(f.metadata, "utf8")).expiresAt, claims.exp * 1000);
  assert.equal(fs.existsSync(path.join(f.stateDirectory, "sync.lock")), false);
});

test("a failed owned update invalidates old handoff metadata but does not delete the global secret", (t) => {
  const f = fixture(t);
  f.enroll();
  f.configure({ mode: "deny" });
  const result = f.run();
  assert.equal(result.status, 1);
  f.checkOutput(result);
  assert.equal(fs.existsSync(f.metadata), false);
  assert.equal(f.native().present, true);
  assert.equal(JSON.parse(fs.readFileSync(f.owner, "utf8")).status, "pending");
  assert.match(f.run().stderr, /uncertain outcome/);
  assert.equal(f.events().filter((event) => event.kind === "set").length, 2);
});

test("unsafe paths, file types and inconsistent metadata are refused without native writes", async (t) => {
  for (const scenario of [
    "checkout-state",
    "checkout-source",
    "relative-source",
    "state-symlink",
    "source-symlink",
    "source-oversized",
    "owner-permissions",
    "metadata-symlink",
    "orphan-metadata",
    "conflicting-metadata",
  ] as const) {
    await t.test(scenario, async (t) => {
      const f = fixture(t);
      if (
        [
          "owner-permissions",
          "metadata-symlink",
          "orphan-metadata",
          "conflicting-metadata",
        ].includes(scenario)
      ) {
        f.enroll();
      }
      const writes = f.events().filter((event) => event.kind === "set").length;
      const env: NodeJS.ProcessEnv = {};
      if (scenario === "checkout-state") {
        env.XDG_STATE_HOME = path.join(root, "never-create-credential-state");
      }
      if (scenario === "checkout-source") {
        env.CODEX_HOME = root;
      }
      if (scenario === "relative-source") {
        env.CODEX_HOME = "relative-codex";
      }
      if (scenario === "state-symlink") {
        fs.symlinkSync(f.home, path.join(f.directory, "state-link"), "dir");
        env.XDG_STATE_HOME = path.join(f.directory, "state-link");
      }
      if (scenario === "source-symlink") {
        const copy = path.join(f.directory, "source-copy.json");
        fs.renameSync(f.source, copy);
        fs.symlinkSync(copy, f.source);
      }
      if (scenario === "source-oversized") {
        fs.writeFileSync(f.source, "x".repeat(1_048_577));
      }
      if (scenario === "owner-permissions") {
        fs.chmodSync(f.owner, 0o644);
      }
      if (scenario === "metadata-symlink") {
        fs.rmSync(f.metadata);
        fs.symlinkSync(f.source, f.metadata);
      }
      if (scenario === "orphan-metadata") {
        fs.rmSync(f.owner);
      }
      if (scenario === "conflicting-metadata") {
        fs.writeFileSync(
          f.metadata,
          JSON.stringify({
            schemaVersion: 1,
            accountId: "account-two",
            expiresAt: Date.now() + 60_000,
          }),
        );
      }
      const source = fs.readFileSync(f.source);
      const result = f.run(writes ? [] : ["--enroll"], env);
      assert.equal(result.status, 1, result.stdout);
      f.checkOutput(result);
      assert.equal(f.events().filter((event) => event.kind === "set").length, writes);
      assert.deepEqual(fs.readFileSync(f.source), source);
      assert.equal(fs.existsSync(path.join(root, "never-create-credential-state")), false);
    });
  }
});

test("metadata publication failure after a native write remains pending and preserves an unexpected directory", (t) => {
  const f = fixture(t);
  f.configure({ mode: "metadata-obstruction" });
  const result = f.run(["--enroll"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /handoff metadata must not be used/);
  assert.equal(f.native().present, true);
  assert.equal(fs.statSync(f.metadata).isDirectory(), true);
  assert.equal(JSON.parse(fs.readFileSync(f.owner, "utf8")).status, "pending");
  assert.match(f.run(["--enroll"]).stderr, /uncertain outcome/);
  assert.equal(f.events().filter((event) => event.kind === "set").length, 1);
  assert.ok(fs.readdirSync(f.stateDirectory).every((name) => !name.endsWith(".tmp")));
  f.checkOutput(result);
});

test("losing a lock during native mutation never publishes metadata or removes a replacement lock", (t) => {
  const f = fixture(t);
  f.configure({ mode: "replace-lock" });
  const result = f.run(["--enroll"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /lock ownership was lost/);
  assert.equal(fs.existsSync(f.metadata), false);
  assert.equal(JSON.parse(fs.readFileSync(f.owner, "utf8")).status, "pending");
  assert.equal(
    fs.readFileSync(path.join(f.stateDirectory, "sync.lock"), "utf8"),
    "replacement lock\n",
  );
  f.checkOutput(result);
});

test("a held synchronization lock is bounded and is never removed or stolen", async (t) => {
  const f = fixture(t);
  f.enroll();
  const lock = path.join(f.stateDirectory, "sync.lock");
  fs.writeFileSync(lock, "other launcher\n", { mode: 0o600 });
  const before = f.events().length;
  await assert.rejects(
    syncCodexCredential({
      sourceFile: f.source,
      stateDirectory: f.stateDirectory,
      lockTimeoutMs: 20,
    }),
    /synchronization is locked/,
  );
  assert.equal(fs.readFileSync(lock, "utf8"), "other launcher\n");
  assert.equal(f.events().length, before);
});

test("interrupting an in-flight native update leaves pending review, removes metadata, and releases only its own lock", async (t) => {
  const f = fixture(t);
  f.enroll();
  fs.rmSync(path.join(f.directory, "setting"));
  f.configure({ delayMs: 5000 });
  const child = spawn(process.execPath, [sync], { env: f.env, stdio: ["ignore", "pipe", "pipe"] });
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
  while (!fs.existsSync(path.join(f.directory, "setting"))) {
    assert.ok(Date.now() < deadline);
    await delay(20);
  }
  child.kill("SIGTERM");
  assert.equal(await done, 1);
  assert.match(output, /interrupted/);
  assert.equal(fs.existsSync(f.metadata), false);
  assert.equal(JSON.parse(fs.readFileSync(f.owner, "utf8")).status, "pending");
  assert.equal(fs.existsSync(path.join(f.stateDirectory, "sync.lock")), false);
  assert.equal(f.events().filter((event) => event.kind === "set").length, 2);
  f.checkOutput({ stdout: output, stderr: "" });
});

test("help and invalid arguments bypass auth/configuration and all native commands", (t) => {
  const f = fixture(t);
  fs.rmSync(f.source);
  fs.writeFileSync(path.join(f.directory, "sbx-pi.toml"), "invalid");
  for (const args of [
    ["--help"],
    ["-h"],
    ["--enroll", "--enroll"],
    ["--force"],
    ["--sandbox", "unrelated"],
  ]) {
    const result = f.run(args);
    assert.equal(result.status, args.length === 1 && ["--help", "-h"].includes(args[0]) ? 0 : 2);
    f.checkOutput(result);
  }
  assert.deepEqual(f.events(), []);
  assert.equal(fs.existsSync(f.stateDirectory), false);
});

test("bounded host commands redact errors, reject cancellation, and do not inherit ambient secrets or Node preloads", async () => {
  const previous = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = "--require /must-not-be-loaded.cjs";
  try {
    const result = await credentialCommand(process.execPath, [
      "-e",
      "console.log(process.env.NODE_OPTIONS ?? 'clean')",
    ]);
    assert.equal(result.stdout.trim(), "clean");
  } finally {
    if (previous === undefined) {
      delete process.env.NODE_OPTIONS;
    } else {
      process.env.NODE_OPTIONS = previous;
    }
  }
  await assert.rejects(
    credentialCommand(process.execPath, [
      "-e",
      `console.error('${privateError}'); process.exit(1)`,
    ]),
    { message: "Host credential command failed; output withheld" },
  );
  await assert.rejects(
    credentialCommand(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { timeoutMs: 50 }),
    /timed out/,
  );
  await assert.rejects(
    credentialCommand(process.execPath, ["-e", "process.stdout.write('x'.repeat(140000))"]),
    /output limit/,
  );
  await assert.rejects(
    credentialCommand("/no-such-credential-executable", []),
    /Could not execute/,
  );
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(
    credentialCommand(process.execPath, [], { signal: abort.signal }),
    /interrupted/,
  );
});

test("nonsecret metadata is strict, finite, expiring, and contains no credential fields", () => {
  const value = { schemaVersion: 1, accountId: "account-one", expiresAt: 6000 };
  assert.deepEqual(codexCredentialMetadata(value, 5000), value);
  for (const invalid of [
    undefined,
    null,
    [],
    { ...value, access: "forbidden" },
    { ...value, schemaVersion: 2 },
    { ...value, accountId: "bad/id" },
    { ...value, expiresAt: Infinity },
    { ...value, expiresAt: "6000" },
    { ...value, expiresAt: 5999.5 },
  ]) {
    assert.equal(codexCredentialMetadata(invalid, 5000), undefined);
  }
  assert.equal(codexCredentialMetadata(value, 6000), undefined);
  assert.equal(codexCredentialMetadata(value, Infinity), undefined);
});
