import { spawn } from "node:child_process";
import { createHash, randomUUID, X509Certificate } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";
import { startProbeEndpoint } from "./credential-probe-endpoint.mts";
import type { AuthObservation, ProbeTransport } from "./credential-probe-endpoint.mts";
import { probeName } from "./credential-keyring-check.mts";
import { hasErrorCode, isObject } from "./runtime-validation.mts";
const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const probeHosts = ["host.docker.internal", "localhost"] as const;
const probeRequestHost = "localhost";
const usage = `Usage: ./scripts/credential-probe --run
       ./scripts/credential-probe --binding-check

--binding-check reads only this probe service's saved credential-approval domains.
It does not create resources, read secrets, or change network policy or approvals.

Host-only, interactive synthetic-credential probe. Requires Node.js 22.19+
with TypeScript stripping, installed project dependencies, sbx, mkcert and busctl.
Requires an existing mkcert CA already trusted by Docker's host-side verifier.
The probe issues a temporary leaf; it never creates/installs a CA or restarts Docker.
Creates only ${probeName} (sandbox and global service secret) and a
loopback HTTPS/WebSocket endpoint. Refuses existing names. Uses native Docker
credential approval; never reads Codex/Pi auth files or changes trust stores.
The guest trusts the disposable endpoint's public leaf only for its test connection.
HTTPS uses the canonical localhost authority through Docker's explicit forward
proxy, never a direct connection to the guest's loopback interface.
Credential routing requests BOTH host.docker.internal and localhost for this
synthetic service; Docker must approve the additional domain natively.
A zero-second workload is launched via sbx run before exec-based transport checks.
Failures include scoped policy logs, fixed 502 error categories and endpoint
connection counters before cleanup; raw upstream response bodies are not printed.
When prompted, run ./scripts/credential-keyring-check in another host terminal
(metadata only), or check your keyring UI. Never print secret values.

Cleans up its sandbox, global secret, endpoint and temporary certificate files.
Docker build cache and the native test-service approval may remain. No host
approval configuration is rewritten. SIGKILL/power loss may require manual cleanup.
`;

type CommandResult = { code: number; stdout: string; stderr: string };
type GuestProbeResult = {
  status?: number;
  phase?: string;
  bearerHash?: string;
  error?: string;
  errorStage?: string;
  peerCertificateSha256?: string;
  peerKnownNames?: string[];
  proxyCaPresent?: boolean;
  proxyFailure?: string;
};

export function assessProbeResult(
  transport: ProbeTransport,
  expected: "initial" | "rotated" | "missing",
  result: GuestProbeResult,
  observedAuth: AuthObservation | undefined,
  endpointCertificateSha256: string,
) {
  const peer =
    typeof result.peerCertificateSha256 === "string" &&
    /^[a-f0-9]{64}$/.test(result.peerCertificateSha256)
      ? result.peerCertificateSha256 === endpointCertificateSha256
        ? "endpoint-direct"
        : "different-certificate"
      : "unknown";
  const passed =
    expected === "missing"
      ? (!observedAuth && result.error === "MISSING_OR_INVALID_DECLARED_SENTINEL") ||
        ([401, 403].includes(result.status ?? 0) &&
          (!observedAuth || ["absent", "other"].includes(observedAuth)))
      : !result.error &&
        result.phase === "response" &&
        result.status === (transport === "sse" ? 200 : 101) &&
        observedAuth === expected &&
        peer === "different-certificate";
  return { peer, passed };
}

export function probeBindingSummary(value: unknown) {
  if (!isObject(value) || (value.bindings !== undefined && !isObject(value.bindings))) {
    throw new Error("Invalid credential-binding metadata");
  }
  const binding = isObject(value.bindings) ? value.bindings[probeName] : undefined;
  if (binding !== undefined && !isObject(binding)) {
    throw new Error("Invalid probe binding metadata");
  }
  const domains = (mechanism: "apiKey" | "oauth"): string[] => {
    const entry = isObject(binding) ? binding[mechanism] : undefined;
    if (entry === undefined) {
      return [];
    }
    if (
      !isObject(entry) ||
      (entry.domains !== undefined &&
        (!Array.isArray(entry.domains) ||
          entry.domains.length > 64 ||
          !entry.domains.every(
            (domain) =>
              typeof domain === "string" && domain.length <= 253 && !/[\s/@?#]/.test(domain),
          )))
    ) {
      throw new Error("Invalid probe approval domains");
    }
    return (entry.domains ?? []) as string[];
  };
  return {
    service: probeName,
    bindingPresent: binding !== undefined,
    requiredMechanism: "apiKey",
    requestedHost: probeRequestHost,
    credentialRouteHosts: [...probeHosts],
    apiKeyDomains: domains("apiKey"),
    oauthDomains: domains("oauth"),
  };
}

function checkProbeBinding() {
  const file = path.join(
    process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"),
    "sbx",
    "credentials.yaml",
  );
  try {
    return {
      approvalFilePresent: true,
      ...probeBindingSummary(parse(fs.readFileSync(file, "utf8"))),
    };
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return { approvalFilePresent: false, ...probeBindingSummary({}) };
    }
    throw new Error(
      "Could not read or validate probe credential-binding metadata; file contents withheld",
      { cause: error },
    );
  }
}

export async function probeCommand(
  executable: string,
  args: string[],
  options: { input?: string; interactive?: boolean; signal?: AbortSignal; timeout?: number } = {},
): Promise<CommandResult> {
  if (options.signal?.aborted) {
    throw new Error("Probe interrupted before command execution");
  }
  return await new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      stdio: options.interactive ? "inherit" : ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let failure: Error | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const stop = (reason: string) => {
      failure ??= new Error(reason);
      child.kill("SIGTERM");
      killTimer ??= setTimeout(() => child.kill("SIGKILL"), 2_000);
    };
    const abort = () => stop("Probe interrupted; a host operation may have an uncertain outcome");
    const timer = setTimeout(() => stop(`${executable} timed out`), options.timeout ?? 30_000);
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) {
      abort();
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length + chunk.length > 262_144) {
        stop("Command output exceeded the probe limit");
      } else {
        stdout += chunk.toString("utf8");
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length + chunk.length > 262_144) {
        stop("Command output exceeded the probe limit");
      } else {
        stderr += chunk.toString("utf8");
      }
    });
    child.stdin?.on("error", () => {
      // An early command exit can close stdin before the synthetic value/source.
      // Its exit status, not an unhandled EPIPE, determines the outcome.
    });
    child.once("error", () => {
      failure ??= new Error(`Could not execute ${executable}`);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", abort);
      if (failure) {
        reject(failure);
      } else {
        resolve({ code: code ?? -1, stdout, stderr });
      }
    });
    child.stdin?.end(options.input ?? "");
  });
}

export function ensureProbeNamesUnused(sandboxNames: string, secretNames: string): void {
  if (sandboxNames.split(/\s+/).includes(probeName) || secretNames.trim()) {
    throw new Error(`Refusing existing ${probeName} resources; inspect them manually first`);
  }
}

export function rejectDiskFallback(result: CommandResult): void {
  if (
    /no keychain|stored on disk|file permissions rather than/i.test(result.stdout + result.stderr)
  ) {
    throw new Error(
      "Docker reported disk fallback; refusing to proceed (synthetic secret will be removed)",
    );
  }
}

export function probeKit(image: string, port: number): string {
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9./:_@-]+$/.test(image) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535
  ) {
    throw new Error("Invalid probe image or local endpoint port");
  }
  return (
    "# syntax=docker/sandbox-kit:3\n" +
    stringify({
      schemaVersion: "3",
      kind: "workload",
      build: `FROM ${image}\nENTRYPOINT ["/bin/sleep"]\nCMD ["0"]\n`,
      capabilities: [
        { type: "com.docker.sandbox/sbx@1" },
        { type: "com.docker.sandbox/long-running@1" },
        {
          type: "com.docker.sandbox/network-policy@1",
          config: { runtime: { allow: probeHosts.map((host) => `${host}:${port}`) } },
        },
        {
          type: "com.docker.sandbox/credential@1",
          config: {
            service: probeName,
            phase: "runtime",
            apiKey: {
              name: "SBX_PI_CREDENTIAL_PROBE_TOKEN",
              proxyManaged: true,
              // The host policy log canonicalizes host.docker.internal to
              // localhost. Test matching both names for the same local endpoint;
              // this is not evidence that canonicalization caused the bypass.
              inject: probeHosts.map((domain) => ({
                domain,
                header: "Authorization",
                format: "Bearer %s",
              })),
            },
          },
        },
      ],
    })
  );
}

export function loadProbeCA(rootDirectory: string, checkout: string): X509Certificate {
  try {
    if (!path.isAbsolute(rootDirectory)) {
      throw new Error("Expected an absolute CA directory");
    }
    const root = fs.realpathSync(rootDirectory);
    if (root === checkout || root.startsWith(`${checkout}${path.sep}`)) {
      throw new Error("CA directory must be outside the checkout");
    }
    // Check key metadata only. mkcert owns signing; never read/copy its CA key.
    if (!fs.statSync(path.join(root, "rootCA-key.pem")).isFile()) {
      throw new Error("Missing CA signing key");
    }
    const certificate = new X509Certificate(fs.readFileSync(path.join(root, "rootCA.pem")));
    if (!certificate.ca) {
      throw new Error("Expected a CA certificate");
    }
    return certificate;
  } catch (error) {
    throw new Error(
      "An existing mkcert CA and signing key outside the checkout are required. Review make -f Makefile.mkcert ca-show / ca-install on the host; no CA is created or installed by this probe.",
      { cause: error },
    );
  }
}

async function runProbe() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(
      "Run --run interactively on the host for native approval and keyring verification",
    );
  }
  const abort = new AbortController();
  const interrupt = () => abort.abort();
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  const command = async (
    executable: string,
    args: string[],
    options: Parameters<typeof probeCommand>[2] = {},
  ) => {
    const result = await probeCommand(executable, args, { signal: abort.signal, ...options });
    if (result.code !== 0) {
      // Captured output is deliberately withheld, including upstream error bodies.
      throw new Error(`${executable} ${args[0] ?? ""} failed (exit ${result.code})`);
    }
    return result;
  };
  let directory: string | undefined;
  let endpoint: Awaited<ReturnType<typeof startProbeEndpoint>> | undefined;
  let secretOwned = false;
  let sandboxOwned = false;
  let pendingMutation = "";
  try {
    const owner = await command("busctl", [
      "--user",
      "call",
      "org.freedesktop.DBus",
      "/org/freedesktop/DBus",
      "org.freedesktop.DBus",
      "NameHasOwner",
      "s",
      "org.freedesktop.secrets",
    ]);
    if (owner.stdout.trim() !== "b true") {
      throw new Error("A running host Secret Service is required; disk fallback is not approved");
    }
    const sandboxes = await command("sbx", ["ls", "--quiet"]);
    const secrets = await command("sbx", ["secret", "ls", "--service", probeName, "--quiet"]);
    ensureProbeNamesUnused(sandboxes.stdout, secrets.stdout);
    const descriptor: unknown = parse(
      fs.readFileSync(path.join(scriptDirectory, "../sbx-kit-pi.yaml"), "utf8"),
    );
    const build =
      descriptor && typeof descriptor === "object" && "build" in descriptor
        ? descriptor.build
        : undefined;
    const image = typeof build === "string" ? /^FROM (\S+)$/.exec(build.trim())?.[1] : undefined;
    if (!image) {
      throw new Error("Expected the kit's current single-FROM image declaration");
    }
    const checkout = fs.realpathSync(path.join(scriptDirectory, ".."));
    const caRoot = await command("mkcert", ["-CAROOT"]);
    const authority = loadProbeCA(caRoot.stdout.trim(), checkout);
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-pi-credential-probe-"));
    fs.chmodSync(directory, 0o700);
    if (fs.realpathSync(directory).startsWith(`${checkout}${path.sep}`)) {
      throw new Error("Host temporary directory must be outside the checkout; adjust TMPDIR");
    }
    await command("mkcert", [
      "-cert-file",
      path.join(directory, "cert.pem"),
      "-key-file",
      path.join(directory, "key.pem"),
      "localhost",
      "host.docker.internal",
      "127.0.0.1",
    ]);
    fs.chmodSync(path.join(directory, "key.pem"), 0o600);
    const tokens: readonly [string, string] = [
      `probe-initial-${randomUUID()}`,
      `probe-rotated-${randomUUID()}`,
    ];
    const issued = new X509Certificate(fs.readFileSync(path.join(directory, "cert.pem")));
    if (issued.ca || !issued.verify(authority.publicKey) || !issued.checkHost(probeRequestHost)) {
      throw new Error("mkcert did not issue the expected endpoint leaf from the existing CA");
    }
    const endpointCertificate = Buffer.from(issued.toString());
    const endpointCertificateSha256 = createHash("sha256").update(issued.raw).digest("hex");
    // Only the PUBLIC leaf goes to the guest, scoped to this probe process.
    const endpointCertificateEnv = `SBX_PI_PROBE_ENDPOINT_CERT_B64=${endpointCertificate.toString("base64")}`;
    endpoint = await startProbeEndpoint(
      fs.readFileSync(path.join(directory, "key.pem")),
      endpointCertificate,
      tokens,
    );
    // Keep the TLS private key outside the kit's build context as well as the guest.
    const kitDirectory = path.join(directory, "kit");
    fs.mkdirSync(kitDirectory, { mode: 0o700 });
    fs.writeFileSync(
      path.join(kitDirectory, "credential-probe.yaml"),
      probeKit(image, endpoint.port),
      { mode: 0o600 },
    );
    const source = fs.readFileSync(
      path.join(scriptDirectory, "credential-probe-client.mts"),
      "utf8",
    );
    console.log(`Local endpoint: 127.0.0.1:${endpoint.port}; temporary resources: ${probeName}`);
    console.log(
      `Guest HTTPS authority: ${probeRequestHost}:${endpoint.port}, via Docker's explicit forward proxy.`,
    );
    console.log(
      `Synthetic credential domains: ${probeHosts.join(", ")}; native approval required.`,
    );
    console.log(
      "No trust-store changes, TLS verification bypass, workspace mount, OAuth login or refresh.",
    );
    console.log(
      "Guest TLS: normal roots + Docker proxy CA when supplied + this test endpoint's public leaf, connection-only.",
    );
    pendingMutation = "initial synthetic secret storage";
    const stored = await command("sbx", ["--no-input", "secret", "set", probeName], {
      input: `${tokens[0]}\n`,
    });
    secretOwned = true;
    pendingMutation = "";
    rejectDiskFallback(stored);
    const prompt = createInterface({
      input: process.stdin,
      output: process.stdout,
      signal: abort.signal,
    });
    let confirmed: string;
    try {
      confirmed = await prompt.question(
        `Verify the NEW ${probeName} record using ./scripts/credential-keyring-check in another host terminal (metadata only), or your keyring UI. Found it? [y/N] `,
        { signal: abort.signal },
      );
    } finally {
      prompt.close();
    }
    if (confirmed.trim().toLowerCase() !== "y") {
      throw new Error("Keyring storage was not confirmed; stopping before sandbox creation");
    }
    console.log(
      "Keyring storage: confirmed by host owner (not independently attested by this script).",
    );
    pendingMutation = "sandbox creation";
    await command(
      "sbx",
      [
        "create",
        "--name",
        probeName,
        "--cpus",
        "1",
        "--memory",
        "1g",
        "--skills",
        "off",
        "--static-mcp",
        "none",
        kitDirectory,
      ],
      { interactive: true, timeout: 600_000 },
    );
    sandboxOwned = true;
    // Match a real agent launch's native runtime path. A saved approval alone
    // does not establish that runtime credential routing has been activated.
    pendingMutation = "native probe runtime activation";
    console.log("Initializing the disposable workload via sbx run (sleep 0).");
    await command("sbx", ["run", "--name", probeName], { interactive: true, timeout: 600_000 });
    pendingMutation = "";
    const binding = checkProbeBinding();
    const missingApprovals = probeHosts.filter((host) => !binding.apiKeyDomains.includes(host));
    if (missingApprovals.length) {
      throw new Error(
        `Native API-key approval missing for ${missingApprovals.join(", ")}. No transport requests were sent. Use Docker's normal approval flow for this synthetic service; do not bypass approval by editing its configuration.`,
      );
    }
    const check = async (
      transport: ProbeTransport,
      expected: "initial" | "rotated" | "missing",
      variant = "declared",
      required = true,
    ) => {
      const id = randomUUID();
      const target = `https://${probeRequestHost}:${endpoint!.port}/${transport}?id=${id}`;
      const response = await probeCommand(
        "sbx",
        [
          "--no-input",
          "exec",
          "-i",
          "--env",
          endpointCertificateEnv,
          probeName,
          "node",
          "--input-type=module-typescript",
          "-",
          target,
          variant,
        ],
        { input: source, signal: abort.signal },
      );
      let result: GuestProbeResult;
      try {
        result = JSON.parse(response.stdout.trim());
      } catch {
        throw new Error(
          `Guest ${transport} probe produced no usable result (exit ${response.code})`,
        );
      }
      if (
        tokens.some(
          (token) => createHash("sha256").update(token).digest("hex") === result.bearerHash,
        )
      ) {
        throw new Error("ISOLATION FAILURE: the guest received the synthetic stored token");
      }
      const observed = endpoint!.observation(id);
      const { peer, passed } = assessProbeResult(
        transport,
        expected,
        result,
        observed?.auth,
        endpointCertificateSha256,
      );
      const proxyCA =
        result.proxyCaPresent === undefined
          ? "unknown"
          : result.proxyCaPresent
            ? "provided"
            : "absent";
      const peerNames = Array.isArray(result.peerKnownNames)
        ? ["host.docker.internal", "localhost", "127.0.0.1"]
            .filter((host) => result.peerKnownNames!.includes(host))
            .join("|") || "none"
        : "unknown";
      const errorStage = ["preflight", "proxy-connect", "endpoint-tls", "endpoint-http"].includes(
        result.errorStage ?? "",
      )
        ? result.errorStage
        : "unknown";
      const proxyFailure = [
        "UPSTREAM_TLS_UNTRUSTED",
        "UPSTREAM_TLS_NAME_MISMATCH",
        "UPSTREAM_CONNECTION_REFUSED",
        "UPSTREAM_DNS_FAILURE",
        "UPSTREAM_TIMEOUT",
        "UPSTREAM_TLS_FAILURE",
        "UNCLASSIFIED_PROXY_FAILURE",
      ].find((category) => category === result.proxyFailure);
      console.log(
        `${passed ? "PASS" : "FAIL"}: ${transport}, ${expected}, ${variant}; status=${result.status ?? "none"}, upstream-auth=${observed?.auth ?? "no request"}, tls-peer=${peer}, tls-names=${peerNames}, proxy-ca=${proxyCA}${proxyFailure ? `, proxy-error=${proxyFailure}` : ""}${result.error ? `, error=${result.error.replace(/[^A-Z0-9_]/g, "")}, stage=${errorStage}` : ""}`,
      );
      if (!passed && required) {
        // Scope diagnostics to this disposable sandbox, while it still exists.
        // The native network-policy table contains hosts/rules/proxy types, not
        // request headers or credential values. Never dump raw error bodies.
        console.log("Sandbox-scoped network-policy log (before cleanup):");
        console.log(
          `Current probe: ${probeHosts.map((host) => `${host}:${endpoint!.port}`).join(" / ")}; other ports below are earlier runs.`,
        );
        const policyLog = await probeCommand(
          "sbx",
          ["--no-input", "policy", "log", probeName, "--type", "network", "--limit", "10"],
          { signal: abort.signal, timeout: 15_000 },
        ).catch(() => undefined);
        if (policyLog?.code === 0) {
          const redacted = tokens
            .reduce((text, token) => text.replaceAll(token, "<synthetic>"), policyLog.stdout)
            .trim();
          console.log(redacted || "No network-policy log entries returned.");
        } else {
          console.log(
            "Network-policy log unavailable; error body withheld. Original probe failure follows.",
          );
        }
        console.log(
          `Endpoint connection summary (current run): ${JSON.stringify(endpoint!.connectionStatus())}`,
        );
        if (proxyFailure === "UPSTREAM_TLS_UNTRUSTED") {
          throw new Error(
            "Docker's proxy response reports an upstream certificate trust failure. Guest-only certificate trust does not configure the host proxy. Stop for review of an already host-trusted certificate or a separately approved host trust setup; do not install a CA, restart the shared daemon, or disable TLS verification automatically.",
          );
        }
        if (peer === "endpoint-direct") {
          throw new Error(
            "The local TLS route presented the endpoint certificate unchanged: TLS was not intercepted. This route cannot verify host header substitution; do not treat it as a failure of Codex/OpenAI credential support.",
          );
        }
        throw new Error(
          "Proxy probe failed. TLS, local-host routing, binding or transport support may be the blocker; do not change trust stores or disable verification to work around it without review.",
        );
      }
    };
    for (const transport of ["sse", "websocket"] as const) {
      await check(transport, "initial");
    }
    // These are deliberate NON-secret header-shape experiments, not guessed
    // Docker sentinels or Pi OAuth credentials. Failure does not hide baseline results.
    for (const variant of ["opaque", "jwt"]) {
      for (const transport of ["sse", "websocket"] as const) {
        await check(transport, "initial", variant, false);
      }
    }
    pendingMutation = "owned synthetic secret rotation";
    const rotated = await command("sbx", ["--no-input", "secret", "set", probeName, "--force"], {
      input: `${tokens[1]}\n`,
    });
    pendingMutation = "";
    rejectDiskFallback(rotated);
    endpoint.rotate();
    for (const transport of ["sse", "websocket"] as const) {
      await check(transport, "rotated");
    }
    // Consume ownership before removal: an uncertain deletion is not retried.
    secretOwned = false;
    pendingMutation = "owned synthetic secret removal";
    await command("sbx", ["--no-input", "secret", "rm", probeName, "--force"]);
    pendingMutation = "";
    for (const transport of ["sse", "websocket"] as const) {
      await check(transport, "missing");
    }
    console.log(
      "Baseline probe complete. Denied bindings/network, existing WebSocket reuse, and real Pi integration remain UNTESTED.",
    );
  } finally {
    if (pendingMutation) {
      console.error(
        `Uncertain/failed operation: ${pendingMutation}. Inspect ${probeName} before any retry; no automatic retry is performed.`,
      );
    }
    for (const [owned, args] of [
      [sandboxOwned, ["--no-input", "rm", probeName, "--force"]],
      [secretOwned, ["--no-input", "secret", "rm", probeName, "--force"]],
    ] as const) {
      if (owned) {
        const result = await probeCommand("sbx", [...args], { timeout: 90_000 }).catch(
          () => undefined,
        );
        if (result?.code !== 0) {
          console.error(
            `Cleanup incomplete: inspect ${probeName} resources on the host; do not delete unrelated resources.`,
          );
          process.exitCode = 1;
        }
      }
    }
    await endpoint?.close().catch(() => {
      console.error("Local endpoint cleanup failed");
      process.exitCode = 1;
    });
    if (directory) {
      fs.rmSync(directory, { recursive: true, force: true });
    }
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
    console.log(
      "Local endpoint stopped. Native approval entries and Docker build cache are not edited or removed.",
    );
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (
    process.argv.length === 2 ||
    (process.argv.length === 3 && ["--help", "-h"].includes(process.argv[2]))
  ) {
    console.log(usage);
  } else if (process.argv.length === 3 && process.argv[2] === "--binding-check") {
    try {
      console.log(JSON.stringify(checkProbeBinding(), null, 2));
    } catch (error) {
      console.error(error instanceof Error ? error.message : "Binding check failed");
      process.exitCode = 1;
    }
  } else if (process.argv.length !== 3 || process.argv[2] !== "--run") {
    console.error(usage);
    process.exitCode = 2;
  } else {
    try {
      await runProbe();
    } catch (error) {
      console.error(error instanceof Error ? error.message : "Credential probe failed");
      process.exitCode = 1;
    }
  }
}
