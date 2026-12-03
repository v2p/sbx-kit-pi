// Test-only transport boundary for a real CLI subprocess. Never loaded by the kit.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import { zstdDecompressSync } from "node:zlib";
import { responseEvents } from "./codex-placeholder.mts";

const trace = process.env.SBX_PI_PROOF_TRACE!;
const record = (event: object) => fs.appendFileSync(trace, `${JSON.stringify(event)}\n`);
const blocked = () => {
  record({ type: "blocked-network" });
  throw new Error("Real network access is forbidden in the offline CLI proof");
};
// Import before deliberately replacing fetch; Pi preserves deliberate overrides.
// This does not replace or patch its dispatcher or provider implementation.
await import(
  new URL("./core/http-dispatcher.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href
);
net.Socket.prototype.connect = blocked;

function checkAuth(url: string, transport: "sse" | "websocket", headers: Headers) {
  if (
    url !== `${transport === "sse" ? "https" : "wss"}://chatgpt.com/backend-api/codex/responses`
  ) {
    blocked();
  }
  assert.equal(headers.get("chatgpt-account-id"), "probe-account-one");
  const bearer = headers.get("authorization")!;
  assert.ok(bearer.startsWith("Bearer "));
  const [header, payload, signature] = bearer.slice(7).split(".");
  assert.deepEqual(JSON.parse(Buffer.from(header, "base64url").toString()), {
    alg: "none",
    typ: "JWT",
  });
  assert.equal(signature, "");
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
  assert.equal(claims.sbx_pi_placeholder, true);
  assert.equal(claims["https://api.openai.com/auth"].chatgpt_account_id, "probe-account-one");
  assert.ok(Number.isSafeInteger(claims.exp) && claims.exp > Date.now() / 1000);
}

function respond(transport: "sse" | "websocket", payload: Record<string, unknown>) {
  const declarations = [...((payload.tools ?? []) as { name: string }[])];
  for (const item of (payload.input ?? []) as { type: string; tools?: { name: string }[] }[]) {
    if (item.type === "additional_tools") {
      declarations.push(...(item.tools ?? []));
    }
  }
  const classification = declarations.some((tool) => tool.name === "submit_agents_classification");
  record({
    type: "request",
    transport,
    kind: classification ? "classifier" : "conversation",
    model: payload.model,
  });
  assert.equal(payload.store, false);
  if (classification) {
    assert.equal(payload.prompt_cache_key, undefined);
    assert.equal(payload.previous_response_id, undefined);
    return responseEvents({
      name: "submit_agents_classification",
      arguments: {
        always: [{ startLine: 1, endLine: 2 }],
        onDemand: [
          {
            name: "proof-environment",
            description: "Load for the offline CLI fixture.",
            ranges: [{ startLine: 3, endLine: 3 }],
          },
        ],
        drop: [],
      },
    });
  }
  assert.equal(declarations.length, 0, "no executable tools in the offline CLI proof");
  return responseEvents();
}

globalThis.fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  const headers = new Headers(init?.headers);
  checkAuth(url, "sse", headers);
  const body =
    headers.get("content-encoding") === "zstd"
      ? zstdDecompressSync(init!.body as Uint8Array).toString("utf8")
      : init?.body;
  assert.equal(typeof body, "string");
  const events = respond("sse", JSON.parse(body as string));
  const rejected = process.env.SBX_PI_PROOF_STATUS === "401";
  return new Response(
    rejected
      ? JSON.stringify({ error: { message: "offline authentication rejected" } })
      : events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    { status: rejected ? 401 : 200, headers: { "content-type": "text/event-stream" } },
  );
};

class OfflineWebSocket extends EventTarget {
  readyState = 0;
  constructor(url: string, options: { headers: Record<string, string> }) {
    super();
    checkAuth(url, "websocket", new Headers(options.headers));
    record({ type: "upgrade" });
    queueMicrotask(() => {
      this.readyState = 1;
      this.dispatchEvent(
        new Event(process.env.SBX_PI_PROOF_TRANSPORT === "websocket" ? "open" : "error"),
      );
    });
  }
  send(data: string) {
    const events = respond("websocket", JSON.parse(data));
    setImmediate(() => {
      for (const event of events) {
        this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
      }
    });
  }
  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
}
globalThis.WebSocket = OfflineWebSocket as unknown as typeof WebSocket;
record({ type: "network-guard-ready" });
