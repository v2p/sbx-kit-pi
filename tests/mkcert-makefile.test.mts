import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const makefile = fileURLToPath(new URL("../Makefile.mkcert", import.meta.url));
const privateMarker = "NOT_A_REAL_CA_PRIVATE_KEY";
const actions = [
  { target: "ca-install", tool: "mkcert", args: ["-install"] },
  { target: "ca-uninstall", tool: "mkcert", args: ["-uninstall"] },
  { target: "daemon-restart", tool: "sbx", args: ["daemon", "restart"] },
];

type Event = { tool: string; args: string[]; trustStores: string; caRoot: string };

// Only fixture tools run: no packages, trust stores or real daemons are changed.
function fixture(t: TestContext) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mkcert-makefile-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const bin = path.join(directory, "bin");
  const caRoot = path.join(directory, "existing CA");
  const trace = path.join(directory, "trace.jsonl");
  fs.mkdirSync(bin);
  fs.mkdirSync(caRoot);
  const caKey = path.join(caRoot, "rootCA-key.pem");
  fs.writeFileSync(caKey, privateMarker, { mode: 0o600 });
  const source = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const tool = path.basename(process.argv[1]);
const args = process.argv.slice(2);
if (tool === 'id') {
  if (JSON.stringify(args) !== JSON.stringify(['-u'])) process.exit(99);
  console.log(process.env.FAKE_UID);
  process.exit(0);
}
fs.appendFileSync(process.env.TRACE, JSON.stringify({ tool, args, trustStores: process.env.TRUST_STORES, caRoot: process.env.CAROOT }) + '\\n');
if (process.env.FAIL_TOOL === tool) process.exit(37);
if (tool === 'sudo' && args[0] === 'apt-get') {
  process.exit(spawnSync(path.join(__dirname, 'apt-get'), args.slice(1), { stdio: 'inherit' }).status ?? 99);
}
if (tool === 'mkcert' && JSON.stringify(args) === JSON.stringify(['-CAROOT'])) {
  console.log(process.env.CAROOT);
  process.exit(0);
}
const allowed = {
  'apt-get': [['update'], ['install', 'mkcert', 'ca-certificates']],
  mkcert: [['-install'], ['-uninstall']],
  sbx: [['daemon', 'restart']],
};
if (!allowed[tool]?.some(expected => JSON.stringify(expected) === JSON.stringify(args))) process.exit(99);
`;
  for (const tool of ["id", "sudo", "apt-get", "mkcert", "sbx"]) {
    fs.writeFileSync(path.join(bin, tool), source, { mode: 0o755 });
  }
  return {
    caRoot,
    run(target?: string, input = "", overrides: NodeJS.ProcessEnv = {}) {
      fs.writeFileSync(trace, "");
      const result = spawnSync(
        "make",
        ["--no-print-directory", "-f", makefile, ...(target ? [target] : [])],
        {
          cwd: directory,
          env: {
            ...process.env,
            PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
            BASH_ENV: "",
            ENV: "",
            MAKEFLAGS: "",
            GNUMAKEFLAGS: "",
            MAKEFILES: "",
            MFLAGS: "",
            TRACE: trace,
            CAROOT: caRoot,
            TRUST_STORES: "nss,java",
            FAKE_UID: "1000",
            FAIL_TOOL: "",
            ...overrides,
          },
          input,
          encoding: "utf8",
          timeout: 20_000,
        },
      );
      assert.ifError(result.error);
      assert.equal((result.stdout + result.stderr).includes(privateMarker), false);
      assert.equal(fs.readFileSync(caKey, "utf8"), privateMarker);
      const events = fs.readFileSync(trace, "utf8").trim();
      return {
        ...result,
        events: events ? events.split("\n").map((line) => JSON.parse(line) as Event) : [],
      };
    },
  };
}

test("mkcert Makefile defaults to side-effect-free help even for root", (t) => {
  const result = fixture(t).run(undefined, "", { FAKE_UID: "0" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /make -f Makefile\.mkcert/);
  for (const target of ["mkcert-install", "ca-show", ...actions.map(({ target }) => target)]) {
    assert(result.stdout.includes(target));
  }
  assert.deepEqual(result.events, []);
});

test("package installation does not trust a CA or restart anything and stops on failure", (t) => {
  const host = fixture(t);
  const installed = host.run("mkcert-install");
  assert.equal(installed.status, 0, installed.stderr);
  assert.deepEqual(
    installed.events.map(({ tool, args }) => ({ tool, args })),
    [
      { tool: "sudo", args: ["apt-get", "update"] },
      { tool: "apt-get", args: ["update"] },
      { tool: "sudo", args: ["apt-get", "install", "mkcert", "ca-certificates"] },
      { tool: "apt-get", args: ["install", "mkcert", "ca-certificates"] },
    ],
  );
  const failed = host.run("mkcert-install", "", { FAIL_TOOL: "apt-get" });
  assert.notEqual(failed.status, 0);
  assert.equal(failed.events.length, 2);
  assert.deepEqual(failed.events.at(-1)?.args, ["update"]);
});

for (const { target, tool, args } of actions) {
  test(`${target} requires confirmation and performs only its explicit action`, (t) => {
    const host = fixture(t);
    for (const input of ["", "no\n", "y\n"]) {
      const rejected = host.run(target, input);
      assert.notEqual(rejected.status, 0);
      assert.match(rejected.stderr, /Cancelled/);
      assert.deepEqual(rejected.events, []);
    }
    const approved = host.run(target, "yes\n");
    assert.equal(approved.status, 0, approved.stderr);
    assert.deepEqual(approved.events, [
      { tool, args, trustStores: tool === "mkcert" ? "system" : "nss,java", caRoot: host.caRoot },
    ]);
    const failed = host.run(target, "yes\n", { FAIL_TOOL: tool });
    assert.notEqual(failed.status, 0);
    assert.equal(failed.events.length, 1);
  });
}

test("ca-show prints only the selected CA directory without changing trust", (t) => {
  const host = fixture(t);
  const result = host.run("ca-show");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), host.caRoot);
  assert.deepEqual(result.events, [
    { tool: "mkcert", args: ["-CAROOT"], trustStores: "nss,java", caRoot: host.caRoot },
  ]);
});

test("host targets reject sudo make before invoking administrative tools", (t) => {
  const host = fixture(t);
  for (const target of ["mkcert-install", "ca-show", ...actions.map(({ target }) => target)]) {
    const result = host.run(target, "yes\n", { FAKE_UID: "0" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /normal host user, not sudo make/);
    assert.deepEqual(result.events, []);
  }
});
