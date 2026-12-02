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
  for (const { logFailure, approveLocalhost, upstreamTLSFailure, caAvailable } of [
    { logFailure: false, approveLocalhost: true, upstreamTLSFailure: false, caAvailable: true },
    { logFailure: true, approveLocalhost: true, upstreamTLSFailure: false, caAvailable: true },
    { logFailure: false, approveLocalhost: false, upstreamTLSFailure: false, caAvailable: true },
    { logFailure: false, approveLocalhost: true, upstreamTLSFailure: true, caAvailable: true },
    { logFailure: false, approveLocalhost: true, upstreamTLSFailure: false, caAvailable: false },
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
if (args[0] === 'ls' || (args[0] === 'secret' && args[1] === 'ls')) {
  process.exit(0);
} else if (args[0] === 'secret' && args[1] === 'set' && args[2] === '${probeName}') {
  const value = fs.readFileSync(0, 'utf8').trim();
  fs.writeFileSync(path.join(root, 'active-secret'), value);
  fs.writeFileSync(path.join(root, 'recorded-synthetic-secret'), value);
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
} else if (args[0] === 'secret' && args[1] === 'rm' && args[2] === '${probeName}') {
  fs.rmSync(path.join(root, 'active-secret'));
} else {
  process.exit(99);
}
`,
        { mode: 0o700 },
      );
      const result = spawnSync("python3", ["-c", terminal, process.execPath, runner, "--run"], {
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
        },
        encoding: "utf8",
        timeout: 30_000,
        maxBuffer: 262_144,
      });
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
