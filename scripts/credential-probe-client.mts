// Standalone guest code, sent through sbx exec stdin. No host files are mounted.
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import type { Socket } from "node:net";

type TLSDiagnostics = {
  peerCertificateSha256?: string;
  peerKnownNames?: string[];
  proxyCaPresent?: boolean;
};
type ProxyFailure =
  | "UPSTREAM_TLS_UNTRUSTED"
  | "UPSTREAM_TLS_NAME_MISMATCH"
  | "UPSTREAM_CONNECTION_REFUSED"
  | "UPSTREAM_DNS_FAILURE"
  | "UPSTREAM_TIMEOUT"
  | "UPSTREAM_TLS_FAILURE"
  | "UNCLASSIFIED_PROXY_FAILURE";

function classifyProxyFailure(body: Buffer): ProxyFailure {
  // Best-effort classification only. Never return captured text or a dynamic
  // error message: a proxy's error body can itself contain credential values.
  const text = body.toString("utf8").toLowerCase();
  if (
    /certificate is valid for|hostname mismatch|not valid for|does not match.*certificate/.test(
      text,
    )
  ) {
    return "UPSTREAM_TLS_NAME_MISMATCH";
  }
  if (
    /unknown authority|self.signed certificate|unable to get.*issuer certificate|unable to verify the first certificate/.test(
      text,
    )
  ) {
    return "UPSTREAM_TLS_UNTRUSTED";
  }
  if (/connection refused|econnrefused/.test(text)) {
    return "UPSTREAM_CONNECTION_REFUSED";
  }
  if (/no such host|enotfound|eai_again/.test(text)) {
    return "UPSTREAM_DNS_FAILURE";
  }
  if (/i\/o timeout|timed out|etimedout|deadline exceeded/.test(text)) {
    return "UPSTREAM_TIMEOUT";
  }
  if (
    /x509|tls:|tls handshake|ssl_error|certificate verify failed|wrong version number|http request to an https server/.test(
      text,
    )
  ) {
    return "UPSTREAM_TLS_FAILURE";
  }
  return "UNCLASSIFIED_PROXY_FAILURE";
}

const tlsDiagnostics: TLSDiagnostics = {};
let failureStage: "preflight" | "proxy-connect" | "endpoint-tls" | "endpoint-http" = "preflight";

function recordPeerCertificate(raw: unknown): boolean {
  if (!Buffer.isBuffer(raw)) {
    return false;
  }
  try {
    const certificate = new X509Certificate(raw);
    tlsDiagnostics.peerCertificateSha256 = createHash("sha256")
      .update(certificate.raw)
      .digest("hex");
    // Report matches against known probe names only. Never dump a peer's raw
    // SAN, subject, issuer, certificate, or hostname-validation error message.
    const names = ["host.docker.internal", "localhost"].filter((host) =>
      certificate.checkHost(host),
    );
    if (certificate.checkIP("127.0.0.1")) {
      names.push("127.0.0.1");
    }
    tlsDiagnostics.peerKnownNames = names;
    return true;
  } catch {
    return false;
  }
}

async function request() {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
    throw new Error("INSECURE_TLS_CONFIGURATION");
  }
  const [address, variant = "declared"] = process.argv.slice(2);
  const target = new URL(address);
  if (
    target.protocol !== "https:" ||
    target.username ||
    target.password ||
    target.hash ||
    !["localhost", "host.docker.internal", "127.0.0.1"].includes(target.hostname) ||
    !/^\/(sse|websocket)\?id=[a-zA-Z0-9-]{1,100}$/.test(target.pathname + target.search)
  ) {
    throw new Error("INVALID_TEST_TARGET");
  }
  const declared = process.env.SBX_PI_CREDENTIAL_PROBE_TOKEN;
  if (!declared || /[\r\n]/.test(declared)) {
    throw new Error("MISSING_OR_INVALID_DECLARED_SENTINEL");
  }
  let bearer = declared;
  if (variant === "opaque") {
    bearer = "probe-not-a-credential";
  } else if (variant === "jwt") {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    bearer = `${encode({ alg: "none", typ: "JWT" })}.${encode({ "https://api.openai.com/auth": { chatgpt_account_id: "probe-account" } })}.`;
  } else if (variant !== "declared") {
    throw new Error("INVALID_BEARER_VARIANT");
  }
  const bearerHash = createHash("sha256").update(bearer).digest("hex");
  const proxyValue =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy;
  if (!proxyValue) {
    throw new Error("MISSING_DOCKER_PROXY");
  }
  const proxy = new URL(proxyValue);
  if (!["http:", "https:"].includes(proxy.protocol) || proxy.username || proxy.password) {
    throw new Error("UNSUPPORTED_DOCKER_PROXY");
  }
  const ca = [...tls.getCACertificates("default")];
  const proxyCA = process.env.PROXY_CA_CERT_B64;
  tlsDiagnostics.proxyCaPresent = Boolean(proxyCA);
  if (proxyCA) {
    const pem = Buffer.from(proxyCA, "base64").toString("utf8");
    if (!pem.includes("-----BEGIN CERTIFICATE-----")) {
      throw new Error("INVALID_DOCKER_PROXY_CA");
    }
    ca.push(pem);
  }
  const encodedCertificate = process.env.SBX_PI_PROBE_ENDPOINT_CERT_B64;
  if (!encodedCertificate || encodedCertificate.length > 16_384) {
    throw new Error("MISSING_OR_OVERSIZED_ENDPOINT_CERTIFICATE");
  }
  const pem = Buffer.from(encodedCertificate, "base64").toString("utf8");
  if (pem.includes("PRIVATE KEY")) {
    throw new Error("INVALID_ENDPOINT_CERTIFICATE");
  }
  const endpointCertificate = new X509Certificate(pem);
  if (endpointCertificate.ca) {
    throw new Error("EXPECTED_ENDPOINT_LEAF_CERTIFICATE");
  }
  const nameMatches =
    target.hostname === "127.0.0.1"
      ? endpointCertificate.checkIP(target.hostname)
      : endpointCertificate.checkHost(target.hostname);
  if (!nameMatches) {
    throw new Error("ENDPOINT_CERTIFICATE_HOSTNAME_MISMATCH");
  }
  // Trust only this disposable endpoint leaf for this connection. No system
  // store, NODE_EXTRA_CA_CERTS, global agent, or TLS verification is changed.
  ca.push(endpointCertificate.toString());

  // Deliberately use the declared forward proxy even for the local test target.
  // Never fall back to a direct connection, change NO_PROXY, or disable TLS.
  failureStage = "proxy-connect";
  const tunnel = await new Promise<Socket | number>((resolve, reject) => {
    const connect = (proxy.protocol === "https:" ? https : http).request(proxy, {
      method: "CONNECT",
      path: target.host,
      headers: { Host: target.host },
      agent: false,
    });
    connect.setTimeout(8_000, () => connect.destroy(new Error("CONNECT_TIMEOUT")));
    connect.once("error", reject);
    connect.once("connect", (response, socket, head) => {
      if (response.statusCode !== 200 || head.length) {
        socket.destroy();
        resolve(response.statusCode ?? 0);
      } else {
        resolve(socket);
      }
    });
    connect.end();
  });
  if (typeof tunnel === "number") {
    return { phase: "connect", status: tunnel, bearerHash, ...tlsDiagnostics };
  }
  failureStage = "endpoint-tls";
  return await new Promise<
    {
      phase: string;
      status: number;
      bearerHash: string;
      proxyFailure?: ProxyFailure;
    } & TLSDiagnostics
  >((resolve, reject) => {
    const socket = tls.connect({
      socket: tunnel,
      servername: target.hostname,
      ca,
      // A CA-issued leaf can be a connection-local trust anchor without
      // importing its issuer CA. Chain/expiry and hostname checks stay enabled.
      allowPartialTrustChain: true,
    });
    let complete = false;
    let received = Buffer.alloc(0);
    let badGatewayBody: Buffer | undefined;
    let proxyFailure: ProxyFailure | undefined;
    const wsKey = randomBytes(16).toString("base64");
    const websocket = target.pathname === "/websocket";
    const finish = (error?: Error, status = 0) => {
      if (complete) {
        return;
      }
      complete = true;
      socket.destroy();
      if (error) {
        reject(error);
      } else {
        resolve({
          phase: "response",
          status,
          bearerHash,
          ...tlsDiagnostics,
          ...(proxyFailure ? { proxyFailure } : {}),
        });
      }
    };
    // Once a valid 502 has arrived, retain its status even if its diagnostic
    // body is incomplete or kept alive. This never turns a failure into success.
    socket.setTimeout(8_000, () =>
      badGatewayBody !== undefined ? finish(undefined, 502) : finish(new Error("RESPONSE_TIMEOUT")),
    );
    socket.once("error", (error) =>
      badGatewayBody !== undefined ? finish(undefined, 502) : finish(error),
    );
    socket.once("close", () =>
      badGatewayBody !== undefined
        ? finish(undefined, 502)
        : finish(new Error("INCOMPLETE_RESPONSE")),
    );
    socket.once("secureConnect", () => {
      const peer = socket.getPeerCertificate();
      if (!recordPeerCertificate(peer.raw)) {
        finish(new Error("MISSING_PEER_CERTIFICATE"));
        return;
      }
      failureStage = "endpoint-http";
      const headers = [
        `${websocket ? "GET" : "POST"} ${target.pathname}${target.search} HTTP/1.1`,
        `Host: ${target.host}`,
        `Authorization: Bearer ${bearer}`,
        ...(websocket
          ? [
              "Connection: Upgrade",
              "Upgrade: websocket",
              "Sec-WebSocket-Version: 13",
              `Sec-WebSocket-Key: ${wsKey}`,
            ]
          : ["Connection: close", "Content-Length: 2", "Content-Type: application/json"]),
      ];
      socket.write(`${headers.join("\r\n")}\r\n\r\n${websocket ? "" : "{}"}`);
    });
    socket.on("data", (chunk: Buffer) => {
      if (complete) {
        return;
      }
      if (received.length + chunk.length > 16_384) {
        finish(new Error("RESPONSE_TOO_LARGE"));
        return;
      }
      received = Buffer.concat([received, chunk]);
      const boundary = received.indexOf("\r\n\r\n");
      if (boundary < 0) {
        return;
      }
      const headers = received.subarray(0, boundary).toString("latin1");
      const status = Number(/^HTTP\/1\.[01] (\d{3})\b/.exec(headers)?.[1] ?? 0);
      const body = received.subarray(boundary + 4);
      if (status === 502) {
        badGatewayBody = body;
        proxyFailure = classifyProxyFailure(body);
        const length = /^content-length:\s*(\d+)\s*$/im.exec(headers)?.[1];
        if (
          (proxyFailure !== "UNCLASSIFIED_PROXY_FAILURE" &&
            proxyFailure !== "UPSTREAM_TLS_FAILURE") ||
          (length !== undefined && body.length >= Number(length))
        ) {
          finish(undefined, status);
        }
      } else if (status !== (websocket ? 101 : 200)) {
        finish(undefined, status);
      } else if (!websocket && body.includes(Buffer.from("data: ok\n\n"))) {
        finish(undefined, status);
      } else if (websocket && body.length >= 4) {
        const accept = createHash("sha1")
          .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
          .digest("base64");
        const acceptHeader = headers
          .split("\r\n")
          .find((line) => /^sec-websocket-accept:/i.test(line));
        if (
          acceptHeader?.slice(acceptHeader.indexOf(":") + 1).trim() !== accept ||
          !body.subarray(0, 4).equals(Buffer.from([0x81, 2, 0x6f, 0x6b]))
        ) {
          finish(new Error("INVALID_WEBSOCKET_RESPONSE"));
        } else {
          finish(undefined, status);
        }
      }
    });
  });
}

try {
  console.log(JSON.stringify(await request()));
} catch (error) {
  // Node's hostname-validation errors retain the public peer certificate even
  // after the socket has been destroyed. Preserve only its hash/known matches.
  const peer = error instanceof Error && "cert" in error ? error.cert : undefined;
  if (peer && typeof peer === "object" && "raw" in peer) {
    recordPeerCertificate(peer.raw);
  }
  // Never print request headers, proxy URLs, upstream bodies, or bearer values.
  const code = error instanceof Error && "code" in error ? String(error.code) : undefined;
  const message = error instanceof Error ? error.message : "PROBE_CLIENT_ERROR";
  const diagnostic = code ?? message;
  console.log(
    JSON.stringify({
      error: /^[A-Z0-9_]+$/.test(diagnostic) ? diagnostic : "PROBE_CLIENT_ERROR",
      errorStage: failureStage,
      ...tlsDiagnostics,
    }),
  );
  process.exitCode = 1;
}
