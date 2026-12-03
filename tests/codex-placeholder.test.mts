import assert from "node:assert/strict";
import test from "node:test";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { placeholderFixture, responseEvents } from "./helpers/codex-placeholder.mts";

const context = {
  messages: [{ role: "user" as const, content: "offline prompt", timestamp: 0 }],
};

function decodePlaceholder(bearer: string) {
  const [header, payload, signature] = bearer.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(header, "base64url").toString()), {
    alg: "none",
    typ: "JWT",
  });
  assert.equal(signature, "", "an unsigned placeholder, not a credential");
  return JSON.parse(Buffer.from(payload, "base64url").toString());
}

test("native auth override preserves Codex identity/catalog and configures the active registry without credentials", async (t) => {
  const f = await placeholderFixture(t);
  const builtin = openaiCodexProvider();
  assert.equal(f.registry.getProvider("openai-codex")?.id, builtin.id);
  assert.equal(f.registry.getProvider("openai-codex")?.baseUrl, builtin.baseUrl);
  assert.deepEqual(f.runtime.getModels("openai-codex"), builtin.getModels());
  assert.equal(f.registry.hasConfiguredAuth(f.model), true);
  assert.ok(f.registry.getAvailable().some((model) => model.id === f.model.id));
  assert.equal(f.registry.getProviderAuthStatus("openai-codex").configured, true);
  assert.deepEqual(await f.runtime.listCredentials(), []);
  assert.equal(f.provider.auth.oauth, undefined, "no guest login or refresh flow");
  // Pi's internal auth/UI tag is api_key, despite the unchanged subscription endpoint.
  assert.equal(f.runtime.isUsingSubscription("openai-codex"), false);
  const auth = await f.registry.getApiKeyAndHeaders(f.model);
  assert.equal(auth.ok, true);
  if (!auth.ok) {
    return;
  }
  assert.ok(auth.apiKey);
  assert.deepEqual(decodePlaceholder(auth.apiKey), {
    "https://api.openai.com/auth": { chatgpt_account_id: "probe-account-one" },
    exp: Math.floor(f.state.metadata!.expiresAt / 1000),
    sbx_pi_placeholder: true,
  });
  assert.equal(f.requests.length, 0, "auth readiness is local, not a network request");
});

for (const transport of ["sse", "websocket"] as const) {
  test(`built-in ${transport} constructs placeholder/account headers through both registry stream entry points`, async (t) => {
    const f = await placeholderFixture(t);
    for (const method of ["streamSimple", "stream"] as const) {
      const events = [];
      const stream = f.registry[method](f.model, context, {
        transport,
        cacheRetention: "none",
        maxTokens: 32,
        headers: {
          "x-proof": method,
          "chatgpt-account-id": "wrong-caller-account",
          Authorization: "Bearer nonsecret-header-negative-control",
        },
        signal: AbortSignal.timeout(2_000),
        timeoutMs: 1_000,
      });
      for await (const event of stream) {
        events.push(event.type);
      }
      const response = await stream.result();
      assert.equal(response.stopReason, "stop", response.errorMessage);
      assert.equal(response.provider, "openai-codex");
      assert.equal(response.model, f.model.id);
      assert.equal(response.usage.totalTokens, 12);
      assert.ok(
        response.content.some((block) => block.type === "text" && block.text === "offline ok"),
      );
      assert.ok(events.includes("start"));
      assert.ok(events.includes("text_delta"));
      assert.equal(events.at(-1), "done");
      const request = f.requests.at(-1)!;
      assert.equal(request.transport, transport, "no fallback may satisfy the WebSocket proof");
      assert.equal(request.headers.get("chatgpt-account-id"), "probe-account-one");
      assert.equal(request.headers.get("x-proof"), method);
      const bearer = request.headers.get("authorization")!;
      assert.ok(bearer.startsWith("Bearer "));
      assert.equal(decodePlaceholder(bearer.slice(7)).sbx_pi_placeholder, true);
      assert.equal(request.payload.model, f.model.id);
      assert.equal(request.payload.store, false);
      assert.equal(request.payload.stream, true);
      if (transport === "websocket") {
        assert.equal(request.payload.type, "response.create");
      }
    }
    assert.equal(f.requests.length, 2);
    assert.deepEqual(await f.runtime.listCredentials(), []);
  });
}

test("an opaque bearer and a caller account header cannot bypass the built-in JWT decoder", async (t) => {
  const f = await placeholderFixture(t, false);
  f.registry.registerProvider({
    ...openaiCodexProvider(),
    auth: {
      apiKey: {
        name: "Offline negative control",
        resolve: async () => ({ auth: { apiKey: "probe-opaque-not-a-credential" } }),
      },
    },
  });
  await f.registry.refresh({ allowNetwork: false });
  assert.equal(f.registry.hasConfiguredAuth(f.model), true);
  const result = await f.registry
    .streamSimple(f.model, context, {
      transport: "sse",
      headers: { "chatgpt-account-id": "probe-account-one" },
    })
    .result();
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage!, /extract accountId/);
  assert.deepEqual(f.requests, []);
});

test("missing, invalid or expired metadata never dispatches, including after a cached readiness check", async (t) => {
  const cases = [
    undefined,
    { accountId: "", expiresAt: Date.now() + 60_000 },
    { accountId: "bad\r\nheader", expiresAt: Date.now() + 60_000 },
    { accountId: "probe-account-one", expiresAt: NaN },
    { accountId: "probe-account-one", expiresAt: Infinity },
    { accountId: "probe-account-one", expiresAt: 0 },
  ];
  for (const metadata of cases) {
    await t.test(metadata ? "invalid metadata" : "missing metadata", async (t) => {
      const f = await placeholderFixture(t);
      assert.equal(f.registry.hasConfiguredAuth(f.model), true);
      f.state.metadata = metadata;
      const result = await f.registry.streamSimple(f.model, context).result();
      assert.equal(result.stopReason, "error");
      assert.deepEqual(f.requests, []);
      await f.registry.refresh({ allowNetwork: false });
      assert.equal(f.registry.hasConfiguredAuth(f.model), false);
    });
  }
  await t.test("expiry during a session is checked at request time", async (t) => {
    const f = await placeholderFixture(t);
    f.state.now = f.state.metadata!.expiresAt;
    assert.equal(f.registry.hasConfiguredAuth(f.model), true, "readiness is a cached snapshot");
    const result = await f.registry.streamSimple(f.model, context).result();
    assert.equal(result.stopReason, "error");
    assert.deepEqual(f.requests, []);
  });
});

test("stored and runtime-key overrides cannot become a secret-bearing fallback; unrelated entries survive", async (t) => {
  const f = await placeholderFixture(t);
  const unrelated = { type: "api_key" as const, key: "unrelated-nonsecret-test-marker" };
  f.stored.set("unrelated-provider", unrelated);
  f.stored.set("openai-codex", { type: "api_key", key: "nonsecret-stored-negative-control" });
  await f.registry.refresh({ allowNetwork: false });
  assert.equal(f.registry.hasConfiguredAuth(f.model), false);
  assert.equal((await f.registry.streamSimple(f.model, context).result()).stopReason, "error");
  f.stored.delete("openai-codex");
  const overridden = await f.registry
    .streamSimple(f.model, context, { apiKey: "nonsecret-runtime-negative-control" })
    .result();
  assert.equal(overridden.stopReason, "error");
  assert.deepEqual(f.requests, []);
  assert.equal(f.stored.get("unrelated-provider"), unrelated);
});

test("metadata is re-resolved for fresh requests without changing the model or provider registration", async (t) => {
  const f = await placeholderFixture(t);
  for (const accountId of ["probe-account-one", "probe-account-two"]) {
    f.state.metadata = { accountId, expiresAt: f.state.now + 30_000 };
    const result = await f.registry
      .streamSimple(f.model, context, { transport: "sse", cacheRetention: "none" })
      .result();
    assert.equal(result.stopReason, "stop", result.errorMessage);
    assert.equal(f.requests.at(-1)!.headers.get("chatgpt-account-id"), accountId);
  }
  assert.equal(f.registry.find("openai-codex", f.model.id)?.id, f.model.id);
  // Local re-resolution only: this does NOT implement safe global account switching.
});

test("built-in auto transport falls back with the same placeholder/account headers, and 401 stays an error", async (t) => {
  const f = await placeholderFixture(t);
  f.state.websocketFailure = true;
  f.state.status = 401;
  const result = await f.registry
    .streamSimple(f.model, context, { transport: "auto", cacheRetention: "none" })
    .result();
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage!, /offline authentication rejected/);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].transport, "sse");
  assert.equal(f.requests[0].headers.get("chatgpt-account-id"), "probe-account-one");
  assert.equal(f.upgrades.length, 1);
  assert.equal(f.upgrades[0].headers.get("chatgpt-account-id"), "probe-account-one");
  assert.equal(
    f.upgrades[0].headers.get("authorization"),
    f.requests[0].headers.get("authorization"),
  );
  assert.equal(
    decodePlaceholder(f.requests[0].headers.get("authorization")!.slice(7)).sbx_pi_placeholder,
    true,
  );
});

test("pre-aborted requests do not dispatch or refresh credentials", async (t) => {
  const f = await placeholderFixture(t);
  const signal = AbortSignal.abort();
  const result = await f.registry.streamSimple(f.model, context, { signal }).result();
  assert.equal(result.stopReason, "aborted");
  assert.deepEqual(f.requests, []);
});

for (const mode of ["tui", "print", "json"] as const) {
  test(`one inline native-provider registration serves an SDK session and compaction in ${mode} extension mode`, async (t) => {
    const f = await placeholderFixture(t, false);
    const settings = SettingsManager.inMemory({
      transport: "sse",
      cacheWarming: "off",
      compaction: { enabled: false, keepRecentTokens: 0 },
      retry: { enabled: false },
    });
    let registrations = 0;
    let startup: ExtensionContext | undefined;
    const loader = new DefaultResourceLoader({
      cwd: f.directory,
      agentDir: f.directory,
      settingsManager: settings,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [
        (pi) => {
          registrations++;
          pi.registerProvider(f.provider);
          pi.on("session_start", (_event, ctx) => {
            startup = ctx;
          });
        },
      ],
    });
    await loader.reload();
    const sessionManager = SessionManager.inMemory(f.directory);
    const { session, extensionsResult } = await createAgentSession({
      cwd: f.directory,
      agentDir: f.directory,
      modelRuntime: f.runtime,
      model: f.model,
      resourceLoader: loader,
      settingsManager: settings,
      sessionManager,
      tools: [],
    });
    t.after(() => session.dispose());
    assert.deepEqual(extensionsResult.errors, []);
    await session.bindExtensions({ mode });
    assert.ok(startup);
    assert.equal(startup.mode, mode);
    // Await the native registry's asynchronous availability snapshot, not an auth bypass.
    await startup.modelRegistry.refresh({ allowNetwork: false });
    assert.equal(startup.modelRegistry.hasConfiguredAuth(session.model!), true);
    assert.equal(
      startup.modelRegistry.getProvider("openai-codex"),
      f.runtime.getProvider("openai-codex"),
    );
    await session.prompt("offline conversation marker");
    assert.equal(session.getLastAssistantText(), "offline ok");
    assert.equal(session.model?.provider, "openai-codex");
    f.state.events = responseEvents();
    const compaction = await session.compact();
    assert.match(compaction.summary, /offline ok/);
    assert.ok(sessionManager.getEntries().some((entry) => entry.type === "compaction"));
    assert.ok(f.requests.length >= 2);
    for (const request of f.requests) {
      assert.equal(request.headers.get("chatgpt-account-id"), "probe-account-one");
      assert.equal(
        decodePlaceholder(request.headers.get("authorization")!.slice(7)).sbx_pi_placeholder,
        true,
      );
    }
    assert.equal(registrations, 1);
    assert.deepEqual(await f.runtime.listCredentials(), []);
    assert.equal(sessionManager.getSessionFile(), undefined);
  });
}
