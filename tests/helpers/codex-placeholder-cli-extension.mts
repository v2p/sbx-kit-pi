// Test-only extension source, copied verbatim to a .ts entry for the CLI loader.
import assert from "node:assert/strict";
import fs from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  const record = (event: object) =>
    fs.appendFileSync(process.env.SBX_PI_PROOF_TRACE!, `${JSON.stringify(event)}\n`);
  const snapshot = (type: string, ctx: ExtensionContext) => {
    const effective = ctx.modelRegistry.getProvider("openai-codex");
    assert.equal(effective?.auth.oauth, undefined);
    assert.equal(effective?.baseUrl, "https://chatgpt.com/backend-api");
    if (ctx.model) {
      assert.equal(
        ctx.model.provider,
        "openai-codex",
        JSON.stringify({
          error: ctx.modelRegistry.getError(),
          status: ctx.modelRegistry.getProviderAuthStatus("openai-codex"),
        }),
      );
      assert.ok(effective?.getModels().some((model) => model.id === ctx.model!.id));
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
