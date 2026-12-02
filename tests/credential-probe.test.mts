import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID, X509Certificate } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { parse } from "yaml";
import { startProbeEndpoint } from "../scripts/credential-probe-endpoint.mts";
import {
  assessProbeResult,
  ensureProbeNamesUnused,
  loadProbeCA,
  probeBindingSummary,
  probeCommand,
  probeKit,
  rejectDiskFallback,
} from "../scripts/credential-probe.mts";
import { createProbePKI } from "./helpers/probe-pki.mts";

const runner = fileURLToPath(new URL("../scripts/credential-probe.mts", import.meta.url));
const client = fs.readFileSync(
  new URL("../scripts/credential-probe-client.mts", import.meta.url),
  "utf8",
);

test("probe refuses pre-existing sandbox or secrets in any scope", () => {
  ensureProbeNamesUnused("unrelated-sandbox\n", "");
  assert.throws(() => ensureProbeNamesUnused("sbx-pi-credential-probe\n", ""), /Refusing existing/);
  assert.throws(() => ensureProbeNamesUnused("", "sbx-pi-credential-probe\n"), /Refusing existing/);
  assert.throws(() => ensureProbeNamesUnused("", "a-scoped-match\n"), /Refusing existing/);
});

test("disk fallback cannot pass as verified keyring storage", () => {
  rejectDiskFallback({ code: 0, stdout: "Stored", stderr: "" });
  for (const field of ["stdout", "stderr"] as const) {
    assert.throws(
      () =>
        rejectDiskFallback({
          code: 0,
          stdout: "",
          stderr: "",
          [field]:
            "No keychain detected - this secret will be stored on disk, protected by file permissions rather than a password",
        }),
      /disk fallback/,
    );
  }
});

test("disposable kit requests only the synthetic local bearer route and no host mounts", () => {
  const kit = parse(probeKit("docker.io/example/probe:1.0.0", 43210));
  assert.equal(kit.schemaVersion, "3");
  assert.equal(kit.kind, "workload");
  assert.match(kit.build, /ENTRYPOINT \["\/bin\/sleep"\]/);
  const requests = kit.capabilities.filter((entry: { type: string }) =>
    entry.type.endsWith("/credential@1"),
  );
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].config, {
    service: "sbx-pi-credential-probe",
    phase: "runtime",
    apiKey: {
      name: "SBX_PI_CREDENTIAL_PROBE_TOKEN",
      proxyManaged: true,
      inject: [
        { domain: "host.docker.internal", header: "Authorization", format: "Bearer %s" },
        { domain: "localhost", header: "Authorization", format: "Bearer %s" },
      ],
    },
  });
  const network = kit.capabilities.find((entry: { type: string }) =>
    entry.type.endsWith("/network-policy@1"),
  );
  assert.deepEqual(network.config, {
    runtime: { allow: ["host.docker.internal:43210", "localhost:43210"] },
  });
  assert.equal(
    kit.capabilities.some((entry: { type: string }) =>
      /host-mount|ssh-agent|volume/.test(entry.type),
    ),
    false,
  );
  for (const port of [0, -1, 65536, 1.5, NaN]) {
    assert.throws(() => probeKit("example/image:1", port), /Invalid/);
  }
  assert.throws(() => probeKit("example/image\nRUN unsafe", 443), /Invalid/);
});

test("binding diagnostics distinguish credential mechanisms and disclose only this probe's domains", () => {
  const summary = probeBindingSummary({
    unrelated: "PRIVATE_METADATA",
    bindings: {
      unrelated: { apiKey: { domains: ["private.example"] } },
      "sbx-pi-credential-probe": {
        oauth: { domains: ["host.docker.internal"] },
        ignored: "PRIVATE_METADATA",
      },
    },
  });
  assert.deepEqual(summary, {
    service: "sbx-pi-credential-probe",
    bindingPresent: true,
    requiredMechanism: "apiKey",
    requestedHost: "localhost",
    credentialRouteHosts: ["host.docker.internal", "localhost"],
    apiKeyDomains: [],
    oauthDomains: ["host.docker.internal"],
  });
  assert.equal(JSON.stringify(summary).includes("PRIVATE_METADATA"), false);
  assert.equal(probeBindingSummary({}).bindingPresent, false);
  for (const domains of ["invalid", [42], ["https://userinfo@example.com/?token=PRIVATE"]]) {
    assert.throws(
      () =>
        probeBindingSummary({ bindings: { "sbx-pi-credential-probe": { apiKey: { domains } } } }),
      /Invalid/,
    );
  }
});

test("host binding check is read-only and needs no sbx or keyring calls", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "probe-binding-test-"));
  try {
    const env = {
      ...process.env,
      XDG_CONFIG_HOME: directory,
      HOME: directory,
      TMPDIR: directory,
      PATH: "",
    };
    const run = () =>
      spawnSync(process.execPath, [runner, "--binding-check"], {
        env,
        encoding: "utf8",
        timeout: 10_000,
      });
    const missing = run();
    assert.equal(missing.status, 0, missing.stderr);
    assert.equal(JSON.parse(missing.stdout).approvalFilePresent, false);
    assert.deepEqual(fs.readdirSync(directory), []);
    fs.mkdirSync(path.join(directory, "sbx"));
    const file = path.join(directory, "sbx", "credentials.yaml");
    const content = JSON.stringify({
      bindings: {
        unrelated: { secret: "PRIVATE_METADATA" },
        "sbx-pi-credential-probe": {
          apiKey: { domains: ["host.docker.internal"] },
          secret: "PRIVATE_METADATA",
        },
      },
    });
    fs.writeFileSync(file, content);
    const found = run();
    assert.equal(found.status, 0, found.stderr);
    assert.deepEqual(JSON.parse(found.stdout).apiKeyDomains, ["host.docker.internal"]);
    assert.equal((found.stdout + found.stderr).includes("PRIVATE_METADATA"), false);
    assert.equal(fs.readFileSync(file, "utf8"), content);
    fs.writeFileSync(file, "bindings: [PRIVATE_METADATA]");
    const malformed = run();
    assert.equal(malformed.status, 1);
    assert.equal((malformed.stdout + malformed.stderr).includes("PRIVATE_METADATA"), false);
    assert.equal(fs.readFileSync(file, "utf8"), "bindings: [PRIVATE_METADATA]");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a successful request or unchanged endpoint certificate cannot prove substitution", () => {
  const endpointHash = "a".repeat(64);
  const result = { phase: "response", status: 200, peerCertificateSha256: "b".repeat(64) };
  assert.deepEqual(assessProbeResult("sse", "initial", result, "initial", endpointHash), {
    peer: "different-certificate",
    passed: true,
  });
  assert.deepEqual(
    assessProbeResult(
      "sse",
      "initial",
      { ...result, peerCertificateSha256: endpointHash },
      "initial",
      endpointHash,
    ),
    { peer: "endpoint-direct", passed: false },
  );
  assert.equal(assessProbeResult("sse", "initial", result, "other", endpointHash).passed, false);
  assert.equal(
    assessProbeResult(
      "sse",
      "initial",
      { ...result, peerCertificateSha256: "" },
      "initial",
      endpointHash,
    ).passed,
    false,
  );
  assert.equal(
    assessProbeResult("websocket", "rotated", { ...result, status: 101 }, "rotated", endpointHash)
      .passed,
    true,
  );
  assert.equal(
    assessProbeResult("sse", "missing", { status: 401 }, "rotated", endpointHash).passed,
    false,
  );
  assert.equal(
    assessProbeResult("sse", "missing", { status: 403 }, undefined, endpointHash).passed,
    true,
  );
});

test("mkcert CA preflight is read-only and refuses absent or workspace-local signing material", (t) => {
  if (spawnSync("openssl", ["version"]).error) {
    t.skip("OpenSSL is required for the local CA fixture");
    return;
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "probe-ca-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const pki = createProbePKI(path.join(directory, "ca"));
  const checkout = path.join(directory, "checkout");
  fs.mkdirSync(checkout);
  const before = fs.readFileSync(pki.rootKeyFile);
  const authority = loadProbeCA(pki.directory, checkout);
  assert(authority.ca);
  assert(new X509Certificate(pki.cert).verify(authority.publicKey));
  assert.throws(() => loadProbeCA(pki.directory, directory), /outside the checkout/);
  assert.throws(() => loadProbeCA("relative-ca", checkout), /existing mkcert CA/);
  const absent = path.join(directory, "absent");
  assert.throws(() => loadProbeCA(absent, checkout), /existing mkcert CA/);
  assert.equal(fs.existsSync(absent), false);
  const empty = path.join(directory, "empty");
  fs.mkdirSync(empty);
  assert.throws(() => loadProbeCA(empty, checkout), /existing mkcert CA/);
  assert.deepEqual(fs.readdirSync(empty), []);
  const notCA = path.join(directory, "not-ca");
  fs.mkdirSync(notCA);
  fs.writeFileSync(path.join(notCA, "rootCA.pem"), pki.cert);
  fs.writeFileSync(path.join(notCA, "rootCA-key.pem"), "PRIVATE_KEY_MUST_NOT_BE_READ");
  assert.throws(() => loadProbeCA(notCA, checkout), /existing mkcert CA/);
  assert.deepEqual(fs.readFileSync(pki.rootKeyFile), before);
});

test("probe command sends synthetic data only on stdin and bounds execution", async () => {
  const input = `synthetic-${randomUUID()}`;
  const result = await probeCommand(
    process.execPath,
    [
      "-e",
      `
    let input = '';
    process.stdin.on('data', chunk => input += chunk);
    process.stdin.on('end', () => console.log(JSON.stringify({
      length: input.length,
      args: process.argv.slice(1),
      envContainsInput: Object.values(process.env).includes(input)
    })));
  `,
    ],
    { input },
  );
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.stdout), {
    length: input.length,
    args: [],
    envContainsInput: false,
  });
  await assert.rejects(
    probeCommand(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { timeout: 50 }),
    /timed out/,
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    probeCommand("must-not-be-executed", [], { signal: controller.signal }),
    /before command execution/,
  );
});

test("help and noninteractive refusal require no host tools or credential side effects", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "probe-help-test-"));
  try {
    for (const [argument, expectedCode] of [
      ["--help", 0],
      ["--run", 1],
      ["--unknown", 2],
    ] as const) {
      const result = spawnSync(process.execPath, [runner, argument], {
        cwd: directory,
        env: { ...process.env, PATH: "", HOME: directory, TMPDIR: directory },
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.equal(result.status, expectedCode, result.stderr);
      assert.deepEqual(fs.readdirSync(directory), []);
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

// A plain CONNECT tunnel exercises the standalone client's proxy/TLS handling.
// It performs NO credential substitution and is not evidence about Docker.
async function tunnelProxy(endpointPort: number) {
  const sockets = new Set<Duplex>();
  const targets: string[] = [];
  const server = http.createServer((_request, response) => response.writeHead(400).end());
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("connect", (request, socket) => {
    targets.push(request.url ?? "");
    if (
      !["host.docker.internal", "localhost"].some(
        (host) => request.url === `${host}:${endpointPort}`,
      )
    ) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const upstream = net.connect(endpointPort, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    sockets.add(upstream);
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
    upstream.on("close", () => {
      sockets.delete(upstream);
      socket.destroy();
    });
    socket.on("close", () => upstream.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  return {
    url: `http://127.0.0.1:${address.port}`,
    targets,
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function runClient(
  target: string,
  environment: Record<string, string>,
  variant = "declared",
) {
  const env = { ...process.env };
  for (const name of [
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "NODE_EXTRA_CA_CERTS",
    "PROXY_CA_CERT_B64",
    "SBX_PI_PROBE_ENDPOINT_CERT_B64",
    "NODE_TLS_REJECT_UNAUTHORIZED",
  ]) {
    delete env[name];
  }
  Object.assign(env, environment);
  return await new Promise<{
    code: number | null;
    stdout: string;
    stderr: string;
    result: {
      status?: number;
      error?: string;
      bearerHash?: string;
      peerCertificateSha256?: string;
      peerKnownNames?: string[];
      errorStage?: string;
      proxyCaPresent?: boolean;
      proxyFailure?: string;
    };
  }>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--input-type=module-typescript", "-", target, variant],
      { env },
    );
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 12_000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.once("error", reject);
    child.once("close", (code) => {
      clearTimeout(timer);
      try {
        resolve({ code, stdout, stderr, result: JSON.parse(stdout) });
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(client);
  });
}

test("local endpoint and standalone client exercise SSE, WebSocket, rotation and safe failures", async (t) => {
  if (spawnSync("openssl", ["version"]).error) {
    t.skip("OpenSSL is required to generate the ephemeral test certificate");
    return;
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "probe-endpoint-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const createCertificate = (name: string, hostname: string, extraHostname?: string) => {
    const result = spawnSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        `/CN=${hostname}`,
        "-addext",
        `subjectAltName=${[hostname, extraHostname]
          .filter(Boolean)
          .map((host) => `DNS:${host}`)
          .join(",")}`,
        "-addext",
        "basicConstraints=critical,CA:FALSE",
        "-keyout",
        path.join(directory, `${name}.key.pem`),
        "-out",
        path.join(directory, `${name}.cert.pem`),
      ],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    return {
      key: fs.readFileSync(path.join(directory, `${name}.key.pem`)),
      cert: fs.readFileSync(path.join(directory, `${name}.cert.pem`)),
    };
  };
  const pki = createProbePKI(path.join(directory, "issued"));
  const { cert, key } = pki;
  const leaf = new X509Certificate(cert);
  assert.equal(leaf.ca, false);
  assert.equal(leaf.verify(leaf.publicKey), false);
  assert.equal(leaf.verify(new X509Certificate(fs.readFileSync(pki.rootFile)).publicKey), true);
  const unrelated = createCertificate("unrelated", "host.docker.internal", "localhost");
  const wrongName = createCertificate("wrong-name", "wrong-host.invalid");
  const canonical = createCertificate("canonical", "localhost");
  const endpointCertificateSha256 = createHash("sha256")
    .update(new X509Certificate(cert).raw)
    .digest("hex");
  const tokens: readonly [string, string] = [`initial-${randomUUID()}`, `rotated-${randomUUID()}`];
  const endpoint = await startProbeEndpoint(key, cert, tokens);
  t.after(() => endpoint.close());
  const proxy = await tunnelProxy(endpoint.port);
  t.after(() => proxy.close());
  const environment = {
    HTTPS_PROXY: proxy.url,
    NO_PROXY: "*", // Explicit probe CONNECT must still go through the proxy.
    SBX_PI_PROBE_ENDPOINT_CERT_B64: cert.toString("base64"),
    SBX_PI_CREDENTIAL_PROBE_TOKEN: tokens[0],
  };
  const target = (transport: string, id: string) =>
    `https://localhost:${endpoint.port}/${transport}?id=${id}`;

  await t.test("both transports authenticate and never echo raw synthetic bearers", async () => {
    for (const [transport, status] of [
      ["sse", 200],
      ["websocket", 101],
    ] as const) {
      const id = randomUUID();
      const response = await runClient(target(transport, id), environment);
      assert.equal(response.code, 0, response.stderr + response.stdout);
      assert.equal(response.result.status, status);
      assert.equal(response.result.peerCertificateSha256, endpointCertificateSha256);
      assert.deepEqual(response.result.peerKnownNames, ["host.docker.internal", "localhost"]);
      assert.equal(response.result.proxyCaPresent, false);
      assert.deepEqual(endpoint.observation(id), { transport, auth: "initial" });
      for (const token of tokens) {
        assert.equal((response.stdout + response.stderr).includes(token), false);
      }
    }
    assert.equal(proxy.targets.length, 2);
  });
  await t.test(
    "non-substituted opaque/JWT-shaped bearers are rejected, not reported as success",
    async () => {
      for (const variant of ["opaque", "jwt"]) {
        for (const transport of ["sse", "websocket"]) {
          const id = randomUUID();
          const response = await runClient(target(transport, id), environment, variant);
          assert.equal(response.result.status, 401);
          assert.equal(endpoint.observation(id)?.auth, "other");
        }
      }
    },
  );
  await t.test("TLS verification is enforced and no direct route is attempted", async () => {
    const before = proxy.targets.length;
    const id = randomUUID();
    const untrusted = {
      ...environment,
      SBX_PI_PROBE_ENDPOINT_CERT_B64: unrelated.cert.toString("base64"),
    };
    const response = await runClient(target("sse", id), untrusted);
    assert.equal(response.code, 1);
    assert.match(
      response.result.error ?? "",
      /UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT_LOCALLY/,
    );
    assert.equal(endpoint.observation(id), undefined);
    assert.equal(proxy.targets.length, before + 1);
    const missingProxy = await runClient(target("sse", randomUUID()), {
      SBX_PI_CREDENTIAL_PROBE_TOKEN: tokens[0],
    });
    assert.equal(missingProxy.result.error, "MISSING_DOCKER_PROXY");
    const insecure = await runClient(target("sse", randomUUID()), {
      ...environment,
      NODE_TLS_REJECT_UNAUTHORIZED: "0",
    });
    assert.equal(insecure.result.error, "INSECURE_TLS_CONFIGURATION");
    assert.equal(proxy.targets.length, before + 1);
  });
  await t.test(
    "an expired CA-issued leaf is rejected even when explicitly pinned",
    async (child) => {
      const expired = createProbePKI(path.join(directory, "expired"), 0);
      // Wait beyond its exact validity endpoint; do not rely on subsecond timing.
      const expiry = Date.parse(new X509Certificate(expired.cert).validTo);
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, expiry - Date.now() + 1_001)));
      const expiredEndpoint = await startProbeEndpoint(expired.key, expired.cert, tokens);
      child.after(() => expiredEndpoint.close());
      const expiredProxy = await tunnelProxy(expiredEndpoint.port);
      child.after(() => expiredProxy.close());
      const id = randomUUID();
      const response = await runClient(`https://localhost:${expiredEndpoint.port}/sse?id=${id}`, {
        ...environment,
        HTTPS_PROXY: expiredProxy.url,
        SBX_PI_PROBE_ENDPOINT_CERT_B64: expired.cert.toString("base64"),
      });
      assert.equal(response.code, 1);
      assert.equal(response.result.error, "CERT_HAS_EXPIRED");
      assert.equal(expiredEndpoint.observation(id), undefined);
    },
  );
  await t.test(
    "hostname verification remains enforced even with a trusted peer certificate",
    async (child) => {
      const wrongEndpoint = await startProbeEndpoint(wrongName.key, wrongName.cert, tokens);
      child.after(() => wrongEndpoint.close());
      const wrongProxy = await tunnelProxy(wrongEndpoint.port);
      child.after(() => wrongProxy.close());
      const id = randomUUID();
      const response = await runClient(
        `https://host.docker.internal:${wrongEndpoint.port}/sse?id=${id}`,
        {
          ...environment,
          HTTPS_PROXY: wrongProxy.url,
          PROXY_CA_CERT_B64: wrongName.cert.toString("base64"),
        },
      );
      assert.equal(response.code, 1);
      assert.equal(response.result.error, "ERR_TLS_CERT_ALTNAME_INVALID");
      assert.equal(response.result.errorStage, "endpoint-tls");
      assert.equal(
        response.result.peerCertificateSha256,
        createHash("sha256").update(new X509Certificate(wrongName.cert).raw).digest("hex"),
      );
      assert.deepEqual(response.result.peerKnownNames, []);
      assert.equal((response.stdout + response.stderr).includes("wrong-host.invalid"), false);
      assert.equal(wrongEndpoint.observation(id), undefined);
    },
  );
  await t.test(
    "canonical localhost authority matches a localhost-only peer without disabling validation",
    async (child) => {
      const canonicalEndpoint = await startProbeEndpoint(canonical.key, canonical.cert, tokens);
      child.after(() => canonicalEndpoint.close());
      const canonicalProxy = await tunnelProxy(canonicalEndpoint.port);
      child.after(() => canonicalProxy.close());
      const env = {
        ...environment,
        HTTPS_PROXY: canonicalProxy.url,
        PROXY_CA_CERT_B64: canonical.cert.toString("base64"),
        SBX_PI_CREDENTIAL_PROBE_TOKEN: "non-secret-placeholder",
      };
      const failedId = randomUUID();
      const mismatch = await runClient(
        `https://host.docker.internal:${canonicalEndpoint.port}/sse?id=${failedId}`,
        env,
      );
      assert.equal(mismatch.result.error, "ERR_TLS_CERT_ALTNAME_INVALID");
      assert.equal(mismatch.result.errorStage, "endpoint-tls");
      assert.deepEqual(mismatch.result.peerKnownNames, ["localhost"]);
      assert.equal(canonicalEndpoint.observation(failedId), undefined);
      for (const transport of ["sse", "websocket"] as const) {
        const id = randomUUID();
        const response = await runClient(
          `https://localhost:${canonicalEndpoint.port}/${transport}?id=${id}`,
          env,
        );
        assert.equal(response.code, 0, response.stderr + response.stdout);
        assert.equal(response.result.error, undefined);
        assert.equal(response.result.status, 401); // TLS works; no substitution is simulated.
        assert.deepEqual(response.result.peerKnownNames, ["localhost"]);
        assert.deepEqual(canonicalEndpoint.observation(id), { transport, auth: "other" });
      }
    },
  );
  await t.test(
    "502 diagnostics classify bounded failure bodies without exposing their contents",
    async (child) => {
      const privateMarker = "PRIVATE_GATEWAY_BODY_MUST_NOT_BE_PRINTED";
      let diagnostic = "";
      let chunked = false;
      const errorServer = https.createServer({ key, cert }, (request, response) => {
        request.resume();
        const prefix = "proxy transport failure:\n";
        const body = `${prefix}${diagnostic}\n${privateMarker}\n${tokens[0]}`;
        response.writeHead(502, {
          "Content-Type": "text/plain",
          Connection: "close",
          ...(chunked ? {} : { "Content-Length": Buffer.byteLength(body) }),
        });
        response.write(prefix);
        setImmediate(() => response.end(body.slice(prefix.length)));
      });
      child.after(async () => {
        errorServer.closeAllConnections();
        await new Promise<void>((resolve) => errorServer.close(() => resolve()));
      });
      await new Promise<void>((resolve) => errorServer.listen(0, "127.0.0.1", resolve));
      const address = errorServer.address();
      assert(address && typeof address !== "string");
      const errorProxy = await tunnelProxy(address.port);
      child.after(() => errorProxy.close());
      for (const [body, expected] of [
        [
          "tls: failed to verify certificate: x509: certificate signed by unknown authority",
          "UPSTREAM_TLS_UNTRUSTED",
        ],
        [
          "x509: certificate is valid for wrong-host.invalid, not localhost",
          "UPSTREAM_TLS_NAME_MISMATCH",
        ],
        ["dial tcp [::1]:12345: connect: connection refused", "UPSTREAM_CONNECTION_REFUSED"],
        ["lookup private.example.invalid: no such host", "UPSTREAM_DNS_FAILURE"],
        ["dial tcp: i/o timeout", "UPSTREAM_TIMEOUT"],
        ["tls: handshake failure", "UPSTREAM_TLS_FAILURE"],
        ["opaque gateway diagnostic", "UNCLASSIFIED_PROXY_FAILURE"],
      ]) {
        diagnostic = body;
        chunked = expected === "UNCLASSIFIED_PROXY_FAILURE";
        const response = await runClient(
          `https://localhost:${address.port}/sse?id=${randomUUID()}`,
          { ...environment, HTTPS_PROXY: errorProxy.url },
        );
        assert.equal(response.code, 0, response.stderr + response.stdout);
        assert.equal(response.result.status, 502);
        assert.equal(response.result.proxyFailure, expected);
        for (const value of [
          privateMarker,
          tokens[0],
          body,
          "private.example.invalid",
          "wrong-host.invalid",
        ]) {
          assert.equal((response.stdout + response.stderr).includes(value), false);
        }
      }
    },
  );
  await t.test(
    "test trust rejects missing certificates, CA certificates and private-key material before connecting",
    async () => {
      const before = proxy.targets.length;
      for (const [certificate, error] of [
        ["", "MISSING_OR_OVERSIZED_ENDPOINT_CERTIFICATE"],
        [
          Buffer.from(tls.rootCertificates[0]).toString("base64"),
          "EXPECTED_ENDPOINT_LEAF_CERTIFICATE",
        ],
        [Buffer.from("PRIVATE KEY").toString("base64"), "INVALID_ENDPOINT_CERTIFICATE"],
        [wrongName.cert.toString("base64"), "ENDPOINT_CERTIFICATE_HOSTNAME_MISMATCH"],
      ]) {
        const response = await runClient(target("sse", randomUUID()), {
          ...environment,
          SBX_PI_PROBE_ENDPOINT_CERT_B64: certificate,
        });
        assert.equal(response.result.error, error);
      }
      assert.equal(proxy.targets.length, before);
    },
  );
  await t.test("missing sentinel and nonlocal targets fail before any request", async () => {
    const before = proxy.targets.length;
    const missing = await runClient(target("sse", randomUUID()), {
      ...environment,
      SBX_PI_CREDENTIAL_PROBE_TOKEN: "",
    });
    assert.equal(missing.result.error, "MISSING_OR_INVALID_DECLARED_SENTINEL");
    const external = await runClient("https://example.com/sse?id=test", environment);
    assert.equal(external.result.error, "INVALID_TEST_TARGET");
    assert.equal(proxy.targets.length, before);
  });
  await t.test(
    "rotation rejects the old bearer and accepts the new one on fresh connections",
    async () => {
      endpoint.rotate();
      for (const transport of ["sse", "websocket"] as const) {
        const old = await runClient(target(transport, randomUUID()), environment);
        assert.equal(old.result.status, 401);
        const id = randomUUID();
        const rotated = await runClient(target(transport, id), {
          ...environment,
          SBX_PI_CREDENTIAL_PROBE_TOKEN: tokens[1],
        });
        assert.equal(rotated.result.status, transport === "sse" ? 200 : 101);
        assert.equal(endpoint.observation(id)?.auth, "rotated");
      }
    },
  );
  await t.test(
    "endpoint telemetry counts failed TLS without retaining peer input or error messages",
    async () => {
      const privateMarker = "PRIVATE_TLS_INPUT_MUST_NOT_BE_PRINTED";
      await new Promise<void>((resolve) => {
        const socket = net.connect(endpoint.port, "127.0.0.1", () => socket.end(privateMarker));
        socket.on("error", () => {});
        socket.once("close", () => setImmediate(resolve));
      });
      assert.equal(JSON.stringify(endpoint.connectionStatus()).includes(privateMarker), false);
    },
  );
  const connections = endpoint.connectionStatus();
  assert(connections.tcpConnections > connections.secureConnections);
  assert(connections.secureConnections >= connections.httpRequests);
  assert(connections.httpRequests > 0);
  assert(Object.values(connections.tlsErrors).some((count) => count > 0));
  assert(
    Object.keys(connections.tlsErrors).every((category) =>
      ["PEER_REJECTED_CERTIFICATE", "PEER_RESET_DURING_TLS", "OTHER_TLS_ERROR"].includes(category),
    ),
  );
});
