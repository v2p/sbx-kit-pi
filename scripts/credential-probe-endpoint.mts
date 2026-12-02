import { createHash } from "node:crypto";
import { createServer } from "node:https";
import type { Duplex } from "node:stream";

export type AuthObservation = "initial" | "rotated" | "absent" | "other";
export type ProbeTransport = "sse" | "websocket";

// A loopback-only observer, not a credential broker: it never forwards requests
// or echoes request headers, bearer values, or request bodies.
export async function startProbeEndpoint(
  key: Buffer,
  cert: Buffer,
  tokens: readonly [string, string],
) {
  let expected: AuthObservation = "initial";
  const observations = new Map<string, { transport: ProbeTransport; auth: AuthObservation }>();
  const sockets = new Set<Duplex>();
  let tcpConnections = 0;
  let secureConnections = 0;
  let httpRequests = 0;
  const tlsErrors = new Map<string, number>();
  const observe = (url: string | undefined, authorization: string | undefined) => {
    const match = /^\/(sse|websocket)\?id=([a-zA-Z0-9-]{1,100})$/.exec(url ?? "");
    if (!match || observations.size >= 64) {
      return undefined;
    }
    const auth: AuthObservation =
      authorization === `Bearer ${tokens[0]}`
        ? "initial"
        : authorization === `Bearer ${tokens[1]}`
          ? "rotated"
          : authorization === undefined
            ? "absent"
            : "other";
    const observation = { transport: match[1] as ProbeTransport, auth };
    observations.set(match[2], observation);
    return observation;
  };
  const server = createServer({ key, cert }, (request, response) => {
    httpRequests++;
    const observation = observe(request.url, request.headers.authorization);
    request.resume();
    if (!observation || observation.transport !== "sse" || request.method !== "POST") {
      response.writeHead(404).end();
      return;
    }
    const accepted = observation.auth === expected;
    const body = accepted ? "data: ok\n\n" : "unauthorized\n";
    response.writeHead(accepted ? 200 : 401, {
      "Content-Type": accepted ? "text/event-stream" : "text/plain",
      "Content-Length": Buffer.byteLength(body),
      Connection: "close",
    });
    response.end(body);
  });
  server.headersTimeout = 5_000;
  server.requestTimeout = 5_000;
  server.maxHeadersCount = 32;
  server.setTimeout(5_000, (socket) => socket.destroy());
  server.on("connection", (socket) => {
    tcpConnections++;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("secureConnection", () => {
    secureConnections++;
  });
  server.on("tlsClientError", (error) => {
    const code = "code" in error ? error.code : undefined;
    const category = [
      "ERR_SSL_TLSV1_ALERT_UNKNOWN_CA",
      "ERR_SSL_SSLV3_ALERT_BAD_CERTIFICATE",
      "ERR_SSL_TLSV1_ALERT_BAD_CERTIFICATE",
    ].includes(typeof code === "string" ? code : "")
      ? "PEER_REJECTED_CERTIFICATE"
      : code === "ECONNRESET"
        ? "PEER_RESET_DURING_TLS"
        : "OTHER_TLS_ERROR";
    tlsErrors.set(category, (tlsErrors.get(category) ?? 0) + 1);
  });
  server.on("upgrade", (request, socket) => {
    httpRequests++;
    const observation = observe(request.url, request.headers.authorization);
    const wsKey = request.headers["sec-websocket-key"];
    if (
      !observation ||
      observation.transport !== "websocket" ||
      request.method !== "GET" ||
      request.headers.upgrade?.toLowerCase() !== "websocket" ||
      request.headers["sec-websocket-version"] !== "13" ||
      typeof wsKey !== "string" ||
      !/^[A-Za-z0-9+/]{22}==$/.test(wsKey)
    ) {
      socket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      return;
    }
    if (observation.auth !== expected) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      return;
    }
    const accept = createHash("sha1")
      .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    // One unmasked server text frame, followed by a normal-close frame. The
    // probe verifies both the upgrade and receipt of this fixed, non-secret data.
    socket.end(Buffer.from([0x81, 2, 0x6f, 0x6b, 0x88, 2, 0x03, 0xe8]));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Local endpoint did not obtain a TCP port");
  }
  return {
    port: address.port,
    rotate: () => {
      expected = "rotated";
    },
    observation: (id: string) => observations.get(id),
    connectionStatus: () => ({
      tcpConnections,
      secureConnections,
      httpRequests,
      tlsErrors: Object.fromEntries(tlsErrors),
    }),
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}
