// Offline compatibility candidate only. Not loaded by the kit or installed image.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import type { Credential, CredentialStore, Provider } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import {
  closeOpenAICodexWebSocketSessions,
  resetOpenAICodexWebSocketDebugStats,
} from "@earendil-works/pi-ai/api/openai-codex-responses";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";

export interface PlaceholderMetadata {
  accountId: string;
  expiresAt: number;
}

const source = "Docker-managed Codex OAuth (offline proof)";

export function placeholderProvider(
  readMetadata: () => PlaceholderMetadata | undefined,
  now: () => number = Date.now,
): Provider {
  const metadata = () => {
    const value = readMetadata();
    return value &&
      typeof value.accountId === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/.test(value.accountId) &&
      Number.isSafeInteger(value.expiresAt) &&
      Math.floor(value.expiresAt / 1000) > Math.floor(now() / 1000)
      ? value
      : undefined;
  };
  return {
    ...openaiCodexProvider(),
    // Pi calls this auth method "apiKey"; it is only its bearer interface.
    // The provider, subscription endpoint, catalog and stream implementations stay Codex.
    // No OAuth credential/login/refresh implementation or secret is installed here.
    auth: {
      apiKey: {
        name: source,
        async check({ credential, signal }) {
          signal.throwIfAborted();
          return !credential && metadata() ? { type: "api_key", source } : undefined;
        },
        async resolve({ credential, signal }) {
          signal.throwIfAborted();
          const value = !credential ? metadata() : undefined;
          if (!value) {
            return undefined;
          }
          const encode = (value: unknown) =>
            Buffer.from(JSON.stringify(value)).toString("base64url");
          const payload = {
            "https://api.openai.com/auth": { chatgpt_account_id: value.accountId },
            exp: Math.floor(value.expiresAt / 1000),
            sbx_pi_placeholder: true,
          };
          return {
            auth: { apiKey: `${encode({ alg: "none", typ: "JWT" })}.${encode(payload)}.` },
            source,
          };
        },
      },
    },
  };
}

// Feed actual built-in parsers, rather than replacing provider streaming.
export function responseEvents(tool?: { name: string; arguments: unknown }): object[] {
  const item = tool
    ? {
        type: "function_call",
        id: "fc_probe",
        call_id: "call_probe",
        name: tool.name,
        arguments: JSON.stringify(tool.arguments),
        status: "completed",
      }
    : {
        type: "message",
        id: "msg_probe",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "offline ok", annotations: [] }],
      };
  return [
    { type: "response.created", response: { id: "resp_probe", status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
    ...(!tool
      ? [{ type: "response.output_text.delta", output_index: 0, delta: "offline ok" }]
      : []),
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_probe",
        status: "completed",
        output: [item],
        usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
      },
    },
  ];
}

interface CapturedRequest {
  transport: "sse" | "websocket";
  url: string;
  headers: Headers;
  payload: Record<string, unknown>;
}

export async function placeholderFixture(t: TestContext, register = true) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-pi-placeholder-"));
  const originalEnv = process.env;
  const originalWebSocket = globalThis.WebSocket;
  // No ambient credentials, real home/config files, catalog network or proxy settings.
  process.env = { PATH: originalEnv.PATH ?? "", HOME: directory, PI_OFFLINE: "1" };
  const requests: CapturedRequest[] = [];
  const upgrades: { url: string; headers: Headers }[] = [];
  const unexpectedRequests: string[] = [];
  const stored = new Map<string, Credential>();
  let writes = 0;
  const rejectWrite = async () => {
    writes++;
    throw new Error("Credential writes are forbidden in the offline proof");
  };
  const credentials: CredentialStore = {
    read: async (provider) => stored.get(provider),
    list: async () => [...stored].map(([providerId, value]) => ({ providerId, type: value.type })),
    modify: rejectWrite,
    delete: rejectWrite,
  };
  const state = {
    now: Date.now(),
    metadata: { accountId: "probe-account-one", expiresAt: Date.now() + 60_000 } as
      PlaceholderMetadata | undefined,
    events: responseEvents(),
    status: 200,
    websocketFailure: false,
  };
  const provider = placeholderProvider(
    () => state.metadata,
    () => state.now,
  );
  const expectedURL = (transport: CapturedRequest["transport"]) =>
    `${transport === "sse" ? "https" : "wss"}://chatgpt.com/backend-api/codex/responses`;
  const checkURL = (url: string, transport: CapturedRequest["transport"]) => {
    if (url !== expectedURL(transport)) {
      unexpectedRequests.push(transport);
      throw new Error("Unexpected network destination in offline proof");
    }
  };
  t.mock.method(
    globalThis,
    "fetch",
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      checkURL(url, "sse");
      const headers = new Headers(init?.headers);
      const body = init?.body;
      let json: string;
      if (headers.get("content-encoding") === "zstd") {
        assert.ok(body instanceof Uint8Array);
        json = zstdDecompressSync(body).toString("utf8");
      } else {
        assert.equal(typeof body, "string");
        json = body as string;
      }
      requests.push({ transport: "sse", url, headers, payload: JSON.parse(json) });
      return new Response(
        state.status === 200
          ? state.events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")
          : JSON.stringify({ error: { message: "offline authentication rejected" } }),
        { status: state.status, headers: { "content-type": "text/event-stream" } },
      );
    },
  );
  class OfflineWebSocket extends EventTarget {
    readyState = 0;
    url: string;
    headers: Headers;
    constructor(url: string, options: { headers: Record<string, string> }) {
      super();
      checkURL(url, "websocket");
      this.url = url;
      this.headers = new Headers(options.headers);
      upgrades.push({ url, headers: this.headers });
      queueMicrotask(() => {
        this.readyState = 1;
        this.dispatchEvent(new Event(state.websocketFailure ? "error" : "open"));
      });
    }
    send(data: string) {
      requests.push({
        transport: "websocket",
        url: this.url,
        headers: this.headers,
        payload: JSON.parse(data),
      });
      setImmediate(() => {
        for (const event of state.events) {
          this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
        }
      });
    }
    close() {
      this.readyState = 3;
      this.dispatchEvent(new Event("close"));
    }
  }
  // Replace the constructor directly to preserve EventTarget/listener identity.
  globalThis.WebSocket = OfflineWebSocket as unknown as typeof WebSocket;
  t.after(() => {
    closeOpenAICodexWebSocketSessions();
    resetOpenAICodexWebSocketDebugStats();
    globalThis.WebSocket = originalWebSocket;
    process.env = originalEnv;
    fs.rmSync(directory, { recursive: true, force: true });
    assert.equal(writes, 0, "no OAuth refresh, login, runtime-key or credential write");
    assert.deepEqual(unexpectedRequests, [], "no other network destinations attempted");
  });
  const runtime = await ModelRuntime.create({
    credentials,
    modelsPath: null,
    refreshOnCreate: false,
  });
  const registry = new ModelRegistry(runtime);
  if (register) {
    registry.registerProvider(provider);
    await registry.refresh({ allowNetwork: false });
  }
  const selected = provider.getModels()[0];
  assert.ok(selected, "the bundled Codex catalog is nonempty");
  const model = registry.find("openai-codex", selected.id);
  assert.ok(model, "use a real bundled Codex model, not a copied catalog");
  return {
    directory,
    state,
    requests,
    upgrades,
    stored,
    credentials,
    provider,
    registry,
    runtime,
    model,
  };
}
