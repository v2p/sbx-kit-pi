import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { parse } from "yaml";
import { createProbePKI } from "./helpers/probe-pki.mts";

const runner = fileURLToPath(new URL("../scripts/credential-probe.mts", import.meta.url));
const probeName = "sbx-pi-credential-probe";

// The terminal is real, but sbx and busctl are fixtures. This exercises the
// host driver's approval/launch/diagnostic/cleanup ordering, NOT Docker routing.
const terminal = `
import os, pty, select, signal, subprocess, sys, time
master, slave = pty.openpty()
child = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
os.close(slave)
received = b''
answered = False
deadline = time.monotonic() + 20
try:
    while True:
        if time.monotonic() > deadline:
            raise TimeoutError('probe terminal timed out')
        ready, _, _ = select.select([master], [], [], 0.1)
        if not ready:
            continue
        try:
            data = os.read(master, 65536)
        except OSError:
            break
        if not data:
            break
        received += data
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()
        if not answered and b'Found it? [y/N]' in received:
            os.write(master, b'y\\n')
            answered = True
    sys.exit(child.wait(timeout=3))
finally:
    if child.poll() is None:
        os.killpg(child.pid, signal.SIGTERM)
        try:
            child.wait(timeout=2)
        except subprocess.TimeoutExpired:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()
    os.close(master)
`;

test("host probe launches the native runtime and collects scoped diagnostics before cleanup", (t) => {
  if (
    spawnSync("python3", ["-c", "import pty"]).status !== 0 ||
    spawnSync("openssl", ["version"]).status !== 0
  ) {
    t.skip("Python pty and OpenSSL are required for the host-driver test");
    return;
  }
  const authorityDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "probe-launch-ca-"));
  t.after(() => fs.rmSync(authorityDirectory, { recursive: true, force: true }));
  const pki = createProbePKI(path.join(authorityDirectory, "ca"));
  const caKey = fs.readFileSync(pki.rootKeyFile);
  const baseline = {
    logFailure: false,
    approveLocalhost: true,
    upstreamTLSFailure: false,
    caAvailable: true,
    scopeMode: "off",
  };
  for (const { logFailure, approveLocalhost, upstreamTLSFailure, caAvailable, scopeMode } of [
    baseline,
    { ...baseline, logFailure: true },
    { ...baseline, approveLocalhost: false },
    { ...baseline, upstreamTLSFailure: true },
    { ...baseline, caAvailable: false },
    ...[
      "preserve",
      "deduplicate",
      "set-denied",
      "remove-denied",
      "fallback",
      "removal-drift",
      "all-read-error",
      "post-removal-read-error",
    ].map((scopeMode) => ({ ...baseline, scopeMode })),
  ]) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "probe-launch-test-"));
    try {
      const bin = path.join(directory, "bin");
      const temporary = path.join(directory, "tmp");
      fs.mkdirSync(bin);
      fs.mkdirSync(temporary);
      const trace = path.join(directory, "trace.jsonl");
      fs.writeFileSync(
        path.join(bin, "busctl"),
        `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(process.env.TRACE, JSON.stringify({ tool: 'busctl', args: process.argv.slice(2) }) + '\\n');
console.log('b true');
`,
        { mode: 0o700 },
      );
      fs.writeFileSync(
        path.join(bin, "mkcert"),
        `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.TRACE, JSON.stringify({ tool: 'mkcert', args }) + '\\n');
if (JSON.stringify(args) === JSON.stringify(['-CAROOT'])) {
  console.log(process.env.FIXTURE_CA);
} else if (args.length === 7 && args[0] === '-cert-file' && args[2] === '-key-file' && JSON.stringify(args.slice(4)) === JSON.stringify(['localhost', 'host.docker.internal', '127.0.0.1'])) {
  fs.copyFileSync(path.join(process.env.FIXTURE_CA, 'leaf.pem'), args[1]);
  fs.copyFileSync(path.join(process.env.FIXTURE_CA, 'leaf-key.pem'), args[3]);
} else {
  process.exit(99);
}
`,
        { mode: 0o700 },
      );
      fs.writeFileSync(
        path.join(bin, "sbx"),
        `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const root = process.env.FIXTURE;
const raw = process.argv.slice(2);
fs.appendFileSync(process.env.TRACE, JSON.stringify({ tool: 'sbx', args: raw }) + '\\n');
const args = raw[0] === '--no-input' ? raw.slice(1) : raw;
if (args[0] === 'ls') {
  process.exit(0);
} else if (args[0] === 'secret' && args[1] === 'ls') {
  if (!args.includes('--quiet') || args[args.indexOf('--service') + 1] !== '${probeName}') process.exit(87);
  const global = Number(fs.existsSync(path.join(root, 'active-secret')));
  const scoped = Number(fs.existsSync(path.join(root, 'scoped-secret')));
  const allScopes = !args.includes('--global') && !args.includes('--sandbox');
  if (allScopes && ((process.env.SCOPE_MODE === 'all-read-error' && global && scoped) || (process.env.SCOPE_MODE === 'post-removal-read-error' && fs.existsSync(path.join(root, 'scoped-removed'))))) {
    console.log('${probeName}\\nPRIVATE_SCOPE_LIST_OUTPUT');
    console.error('opaque PRIVATE_SCOPE_LIST_ERROR'); process.exit(1);
  }
  let count = args.includes('--global') ? global : args.includes('--sandbox') ? scoped : global + scoped;
  if (process.env.SCOPE_MODE === 'deduplicate') count = Math.min(count, 1);
  if (process.env.SCOPE_MODE === 'removal-drift' && fs.existsSync(path.join(root, 'scoped-removed')) && !args.includes('--global') && !args.includes('--sandbox')) count++;
  if (count) console.log(Array(count).fill('${probeName}').join('\\n'));
} else if (args[0] === 'secret' && args[1] === 'set' && args[2] === '${probeName}') {
  const value = fs.readFileSync(0, 'utf8').trim();
  if (args.includes('--sandbox')) {
    if (args[args.indexOf('--sandbox') + 1] !== '${probeName}' || args.includes('--force')) process.exit(86);
    if (process.env.SCOPE_MODE === 'set-denied') { console.error(value + ' PRIVATE_SCOPE_ERROR already exists; use --force'); process.exit(1); }
    fs.writeFileSync(path.join(root, 'scoped-secret'), value);
    fs.writeFileSync(path.join(root, 'recorded-scoped-secret'), value);
    console.log(value + ' PRIVATE_SCOPE_OUTPUT');
    if (process.env.SCOPE_MODE === 'fallback') console.error('No keychain: credentials stored on disk');
  } else {
    fs.writeFileSync(path.join(root, 'active-secret'), value);
    fs.writeFileSync(path.join(root, 'recorded-synthetic-secret'), value);
  }
} else if (args[0] === 'create' && args[args.indexOf('--name') + 1] === '${probeName}') {
  const kit = args.at(-1);
  fs.writeFileSync(path.join(root, 'kit.json'), JSON.stringify({ files: fs.readdirSync(kit), source: fs.readFileSync(path.join(kit, 'credential-probe.yaml'), 'utf8') }));
} else if (JSON.stringify(args) === JSON.stringify(['run', '--name', '${probeName}'])) {
  fs.writeFileSync(path.join(root, 'runtime-started'), 'yes');
  fs.mkdirSync(path.join(root, 'sbx'), { recursive: true });
  const domains = process.env.APPROVE_LOCALHOST === 'yes' ? ['host.docker.internal', 'localhost'] : ['host.docker.internal'];
  fs.writeFileSync(path.join(root, 'sbx', 'credentials.yaml'), JSON.stringify({ bindings: { '${probeName}': { apiKey: { domains } } } }));
} else if (args[0] === 'exec') {
  if (!fs.existsSync(path.join(root, 'runtime-started'))) process.exit(88);
  const certificate = args[args.indexOf('--env') + 1].split('=').slice(1).join('=');
  const peer = new crypto.X509Certificate(Buffer.from(certificate, 'base64'));
  const upstreamTLSFailure = process.env.UPSTREAM_TLS_FAILURE === 'yes';
  console.log(JSON.stringify({ phase: 'response', status: upstreamTLSFailure ? 502 : 401,
    bearerHash: crypto.createHash('sha256').update('non-secret-sentinel').digest('hex'),
    peerCertificateSha256: upstreamTLSFailure ? 'f'.repeat(64) : crypto.createHash('sha256').update(peer.raw).digest('hex'),
    peerKnownNames: ['host.docker.internal', 'localhost', 'PRIVATE_TLS_NAME_MUST_NOT_BE_PRINTED'],
    proxyFailure: upstreamTLSFailure ? 'UPSTREAM_TLS_UNTRUSTED' : 'PRIVATE_PROXY_FAILURE_MUST_NOT_BE_PRINTED',
    proxyCaPresent: true }));
} else if (args[0] === 'policy' && args[1] === 'log' && args[2] === '${probeName}') {
  if (process.env.LOG_FAILURE === 'yes') {
    console.error('PRIVATE_POLICY_ERROR_MUST_NOT_BE_PRINTED');
    process.exit(1);
  }
  console.log('PROXY           HOST');
  console.log(process.env.UPSTREAM_TLS_FAILURE === 'yes' ? 'forward  localhost' : 'forward-bypass  host.docker.internal');
  // Deliberately test redaction of our own synthetic value even though the
  // documented native table contains no credentials.
  console.log(fs.readFileSync(path.join(root, 'active-secret'), 'utf8'));
} else if (args[0] === 'rm' && args[1] === '${probeName}') {
  fs.writeFileSync(path.join(root, 'sandbox-removed'), 'yes');
  fs.rmSync(path.join(root, 'scoped-secret'), { force: true });
} else if (args[0] === 'secret' && args[1] === 'rm' && args[2] === '${probeName}') {
  if (args.includes('--sandbox')) {
    if (args[args.indexOf('--sandbox') + 1] !== '${probeName}') process.exit(85);
    if (process.env.SCOPE_MODE === 'remove-denied') { console.error('PRIVATE_SCOPE_ERROR'); process.exit(1); }
    fs.rmSync(path.join(root, 'scoped-secret'));
    fs.writeFileSync(path.join(root, 'scoped-removed'), 'yes');
  } else fs.rmSync(path.join(root, 'active-secret'));
} else {
  process.exit(99);
}
`,
        { mode: 0o700 },
      );
      const result = spawnSync(
        "python3",
        [
          "-c",
          terminal,
          process.execPath,
          runner,
          "--run",
          ...(scopeMode === "off" ? [] : ["--check-scopes"]),
        ],
        {
          env: {
            ...process.env,
            PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
            HOME: directory,
            XDG_CONFIG_HOME: directory,
            TMPDIR: temporary,
            TRACE: trace,
            FIXTURE: directory,
            FIXTURE_CA: caAvailable ? pki.directory : path.join(directory, "missing-ca"),
            LOG_FAILURE: logFailure ? "yes" : "no",
            APPROVE_LOCALHOST: approveLocalhost ? "yes" : "no",
            UPSTREAM_TLS_FAILURE: upstreamTLSFailure ? "yes" : "no",
            SCOPE_MODE: scopeMode,
          },
          encoding: "utf8",
          timeout: 30_000,
          maxBuffer: 262_144,
        },
      );
      const output = result.stdout + result.stderr;
      assert.equal(result.status, 1, output);
      if (!caAvailable) {
        assert.match(output, /existing mkcert CA and signing key outside the checkout/);
        const events = fs
          .readFileSync(trace, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { tool: string; args: string[] });
        assert.deepEqual(
          events.filter(({ tool }) => tool === "mkcert").map(({ args }) => args),
          [["-CAROOT"]],
        );
        assert(
          events
            .filter(({ tool }) => tool === "sbx")
            .every(({ args }) => args[0] === "ls" || (args[0] === "secret" && args[1] === "ls")),
        );
        assert.equal(fs.existsSync(path.join(directory, "missing-ca")), false);
        assert.equal(fs.existsSync(path.join(directory, "recorded-synthetic-secret")), false);
        assert.deepEqual(fs.readdirSync(temporary), []);
        assert.deepEqual(fs.readFileSync(pki.rootKeyFile), caKey);
        continue;
      }
      if (scopeMode !== "off") {
        const scopeCalls = fs
          .readFileSync(trace, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { tool: string; args: string[] })
          .filter(({ tool }) => tool === "sbx")
          .map(({ args }) => (args[0] === "--no-input" ? args.slice(1) : args));
        assert.match(
          output,
          /PASS: secret-scopes, global-only; global=1, sandbox=0, all=1, names=expected/,
        );
        const sets = scopeCalls.filter(
          (args) => args[0] === "secret" && args[1] === "set" && args.includes("--sandbox"),
        );
        const removals = scopeCalls.filter(
          (args) => args[0] === "secret" && args[1] === "rm" && args.includes("--sandbox"),
        );
        assert.deepEqual(sets, [["secret", "set", probeName, "--sandbox", probeName]]);
        assert.equal(
          removals.length,
          scopeMode === "set-denied" ? 0 : 1,
          "scoped removals are never retried",
        );
        if (removals.length) {
          assert.deepEqual(removals[0], [
            "secret",
            "rm",
            probeName,
            "--sandbox",
            probeName,
            "--force",
          ]);
          assert(
            scopeCalls.indexOf(removals[0]) < scopeCalls.findIndex((args) => args[0] === "rm"),
          );
        }
        for (const file of ["recorded-synthetic-secret", "recorded-scoped-secret"]) {
          if (fs.existsSync(path.join(directory, file))) {
            assert.equal(
              output.includes(fs.readFileSync(path.join(directory, file), "utf8")),
              false,
            );
          }
        }
        assert.equal(output.includes("PRIVATE_SCOPE"), false);
        if (scopeMode === "preserve") {
          assert.match(
            output,
            /PASS: secret-scopes, with-override; global=1, sandbox=1, all=2, names=expected/,
          );
          assert.match(
            output,
            /PASS: secret-scopes, after-scoped-removal; global=1, sandbox=0, all=1, names=expected/,
          );
          assert.match(
            output,
            /transport precedence and production synchronization remain unverified/,
          );
          assert(
            scopeCalls.indexOf(removals[0]) < scopeCalls.findIndex((args) => args[0] === "run"),
          );
          assert.notEqual(
            fs.readFileSync(path.join(directory, "recorded-synthetic-secret"), "utf8"),
            fs.readFileSync(path.join(directory, "recorded-scoped-secret"), "utf8"),
          );
        } else {
          assert.equal(
            scopeCalls.some((args) => ["run", "exec", "policy"].includes(args[0])),
            false,
          );
          assert.equal(output.includes("Secret scope listing check complete"), false);
          if (scopeMode === "all-read-error" || scopeMode === "post-removal-read-error") {
            const stage = scopeMode === "all-read-error" ? "with-override" : "after-scoped-removal";
            const sandboxCount = scopeMode === "all-read-error" ? 1 : 0;
            assert.match(output, /OBSERVED: scoped synthetic secret set returned exit 0/);
            assert.ok(
              output.includes(`READ: secret-scope-read, ${stage}, global; count=1, names=expected`),
            );
            assert.ok(
              output.includes(
                `READ: secret-scope-read, ${stage}, sandbox; count=${sandboxCount}, names=expected`,
              ),
            );
            assert.ok(
              output.includes(
                `FAIL: secret-scope-read, ${stage}, all; count=unavailable; sbx secret ls (all scope) failed (exit 1; category=UNCLASSIFIED_NATIVE_FAILURE)`,
              ),
            );
            assert.ok(
              output.includes(
                `FAIL: secret-scopes, ${stage}; global=1, sandbox=${sandboxCount}, all=unavailable, names=unavailable`,
              ),
            );
            assert.equal(
              output.includes("Uncertain/failed operation:"),
              false,
              "a failed read is not a failed write",
            );
            assert.equal(
              scopeCalls.filter(
                (args) =>
                  args[0] === "secret" &&
                  args[1] === "ls" &&
                  !args.includes("--global") &&
                  !args.includes("--sandbox"),
              ).length,
              4,
              "one preflight and three distinct stage reads, no retry",
            );
            if (scopeMode === "all-read-error") {
              assert.match(
                output,
                /PASS: secret-scopes, after-scoped-removal; global=1, sandbox=0, all=1, names=expected/,
              );
            }
            assert.match(
              output,
              /do not enable production synchronization based on list comparison/,
            );
          } else if (scopeMode === "deduplicate" || scopeMode === "removal-drift") {
            assert.match(
              output,
              scopeMode === "deduplicate"
                ? /FAIL: secret-scopes, with-override; global=1, sandbox=1, all=1/
                : /FAIL: secret-scopes, after-scoped-removal; global=1, sandbox=0, all=2/,
            );
            assert.match(
              output,
              /do not enable production synchronization based on list comparison/,
            );
          } else if (scopeMode === "fallback") {
            assert.match(output, /Docker reported disk fallback/);
          } else {
            assert.match(
              output,
              new RegExp(
                `Uncertain/failed operation: scoped synthetic secret ${scopeMode === "set-denied" ? "storage" : "removal"}`,
              ),
            );
            assert.match(
              output,
              scopeMode === "set-denied"
                ? /sbx secret set \(sandbox scope\) failed \(exit 1; category=CONFIRMATION_OR_OVERWRITE_REQUIRED\)/
                : /sbx secret rm \(sandbox scope\) failed \(exit 1; category=UNCLASSIFIED_NATIVE_FAILURE\)/,
            );
            assert.match(output, /native output withheld/);
          }
          assert.equal(fs.existsSync(path.join(directory, "active-secret")), false);
          assert.equal(fs.existsSync(path.join(directory, "scoped-secret")), false);
          assert.equal(fs.readFileSync(path.join(directory, "sandbox-removed"), "utf8"), "yes");
          assert.deepEqual(fs.readdirSync(temporary), []);
          assert.deepEqual(fs.readFileSync(pki.rootKeyFile), caKey);
          continue;
        }
      }
      assert.match(output, /Initializing the disposable workload via sbx run/);
      assert.equal(output.includes("PRIVATE_POLICY_ERROR_MUST_NOT_BE_PRINTED"), false);
      assert.equal(output.includes("PRIVATE_TLS_NAME_MUST_NOT_BE_PRINTED"), false);
      assert.equal(output.includes("PRIVATE_PROXY_FAILURE_MUST_NOT_BE_PRINTED"), false);
      if (approveLocalhost) {
        if (upstreamTLSFailure) {
          assert.match(output, /proxy-error=UPSTREAM_TLS_UNTRUSTED/);
          assert.match(output, /proxy response reports an upstream certificate trust failure/);
          assert.match(
            output,
            /do not install a CA, restart the shared daemon, or disable TLS verification automatically/,
          );
        } else {
          assert.match(output, /TLS was not intercepted/);
        }
        assert.match(output, /Endpoint connection summary \(current run\):/);
        const port = /Local endpoint: 127\.0\.0\.1:(\d+)/.exec(output)?.[1];
        assert(port);
        assert(
          output.includes(
            `Current probe: host.docker.internal:${port} / localhost:${port}; other ports below are earlier runs.`,
          ),
        );
        if (logFailure) {
          assert.match(output, /Network-policy log unavailable/);
        } else {
          assert.match(output, upstreamTLSFailure ? /forward\s+localhost/ : /forward-bypass/);
          assert.match(output, /<synthetic>/);
        }
      } else {
        assert.match(output, /Native API-key approval missing for localhost/);
        assert.match(output, /No transport requests were sent/);
      }
      const secret = fs.readFileSync(path.join(directory, "recorded-synthetic-secret"), "utf8");
      assert.equal(output.includes(secret), false);
      const events = fs
        .readFileSync(trace, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { tool: string; args: string[] });
      assert.equal(JSON.stringify(events).includes(secret), false);
      const signing = events.filter((event) => event.tool === "mkcert");
      assert.equal(signing.length, 2);
      assert.deepEqual(signing[0].args, ["-CAROOT"]);
      assert.deepEqual(signing[1].args.slice(4), [
        "localhost",
        "host.docker.internal",
        "127.0.0.1",
      ]);
      assert(
        signing.every(({ args }) => !args.includes("-install") && !args.includes("-uninstall")),
      );
      assert.deepEqual(fs.readFileSync(pki.rootKeyFile), caKey);
      const calls = events
        .filter((event) => event.tool === "sbx")
        .map(({ args }) => (args[0] === "--no-input" ? args.slice(1) : args));
      const index = (verb: string) => calls.findIndex((args) => args[0] === verb);
      assert(index("create") < index("run") && index("run") < index("rm"));
      assert.deepEqual(calls[index("run")], ["run", "--name", probeName]);
      if (scopeMode === "off") {
        assert(
          calls.every((args) => !args.includes("--sandbox")),
          "baseline does not mutate or inspect a scoped entry",
        );
      }
      if (approveLocalhost) {
        assert(
          index("run") < index("exec") &&
            index("exec") < index("policy") &&
            index("policy") < index("rm"),
        );
        const target = calls[index("exec")].find((argument) => argument.startsWith("https://"));
        assert(target);
        assert.equal(new URL(target).hostname, "localhost");
        assert.deepEqual(calls[index("policy")], [
          "policy",
          "log",
          probeName,
          "--type",
          "network",
          "--limit",
          "10",
        ]);
      } else {
        assert.equal(index("exec"), -1);
        assert.equal(index("policy"), -1);
      }
      assert(
        calls.every(
          (args) => !args.includes("--all") && !(args[0] === "policy" && args[1] !== "log"),
        ),
      );
      assert.equal(fs.existsSync(path.join(directory, "active-secret")), false);
      assert.equal(fs.readFileSync(path.join(directory, "sandbox-removed"), "utf8"), "yes");
      assert.deepEqual(fs.readdirSync(temporary), []);
      const kit = JSON.parse(fs.readFileSync(path.join(directory, "kit.json"), "utf8"));
      assert.deepEqual(kit.files, ["credential-probe.yaml"]);
      const descriptor = parse(kit.source);
      assert.match(descriptor.build, /CMD \["0"\]/);
      const credential = descriptor.capabilities.find((capability: { type: string }) =>
        capability.type.endsWith("/credential@1"),
      );
      assert.deepEqual(
        credential.config.apiKey.inject.map((route: { domain: string }) => route.domain),
        ["host.docker.internal", "localhost"],
      );
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
});
