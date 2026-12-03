// Test-only extension source, copied verbatim to a .ts entry for the CLI loader.
import assert from "node:assert/strict";
import fs from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { placeholderProvider } from "./codex-placeholder-provider.mts";

export default async function (pi: ExtensionAPI) {
  const record = (event: object) =>
    fs.appendFileSync(process.env.SBX_PI_PROOF_TRACE!, `${JSON.stringify(event)}\n`);
  const state = process.env.SBX_PI_PROOF_METADATA;
  const metadata =
    state === "missing"
      ? undefined
      : {
          accountId: "probe-account-one",
          expiresAt: state === "expired" ? Date.now() - 1_000 : Date.now() + 60_000,
        };
  const provider = placeholderProvider(() => metadata);
  // Exercise an awaited asynchronous factory, not registration from a late hook.
  await new Promise<void>((resolve) => setImmediate(resolve));
  pi.registerProvider(provider);
  record({ type: "registered" });
  const snapshot = (type: string, ctx: ExtensionContext) => {
    const effective = ctx.modelRegistry.getProvider("openai-codex");
    assert.equal(effective?.auth.oauth, undefined);
    assert.equal(effective?.baseUrl, provider.baseUrl);
    if (ctx.model) {
      assert.equal(ctx.model.provider, "openai-codex");
      assert.ok(provider.getModels().some((model) => model.id === ctx.model!.id));
    }
    record({
      type,
      mode: ctx.mode,
      hasUI: ctx.hasUI,
      provider: ctx.model?.provider,
      model: ctx.model?.id,
      ready: ctx.model ? ctx.modelRegistry.hasConfiguredAuth(ctx.model) : false,
    });
  };
  pi.on("session_start", (_event, ctx) => snapshot("startup", ctx));
  pi.on("before_agent_start", (_event, ctx) => snapshot("before-agent", ctx));
  pi.on("agent_settled", () => record({ type: "settled" }));
  pi.on("session_before_compact", (_event, ctx) => snapshot("before-compact", ctx));
  pi.on("session_compact", (event) => {
    assert.equal(event.fromExtension, false);
    assert.match(event.compactionEntry.summary, /offline ok/);
    record({ type: "compacted" });
  });
  pi.on("session_shutdown", () => record({ type: "shutdown" }));
}
