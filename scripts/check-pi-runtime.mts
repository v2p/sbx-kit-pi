import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import { createRequire, findPackageJSON } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

// Exercise the actual Pi install, both in checkout tests and the image smoke test.
const root = path.resolve(process.argv[2] ?? ".");
const metadata = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as {
  overrides: Record<string, string>;
};
const entry = path.join(root, "node_modules/@earendil-works/pi-coding-agent/dist/index.js");
const piRequire = createRequire(entry);
const moduleUrl = (relative: string) =>
  pathToFileURL(path.join(path.dirname(entry), relative)).href;

// Check the copies Pi and MCP actually resolve, not only the lockfile or top-level tree.
for (const dependency of ["cross-spawn", "minimatch"]) {
  assert.equal(piRequire(`${dependency}/package.json`).version, metadata.overrides[dependency]);
}
const mcpManifest = findPackageJSON("@earendil-works/pi-mcp", pathToFileURL(entry));
assert.ok(mcpManifest);
const mcpRequire = createRequire(mcpManifest);
assert.equal(mcpRequire("cross-spawn/package.json").version, metadata.overrides["cross-spawn"]);

const argument = "literal argument with spaces & $() ; 'quotes'";
const { spawnProcessSync } = await import(moduleUrl("utils/child-process.js"));
const child = spawnProcessSync(
  process.execPath,
  ["-e", "process.stdout.write(process.argv[1])", argument],
  {
    encoding: "utf8",
    timeout: 5_000,
  },
);
assert.equal(child.status, 0, `${child.error ?? ""}\n${child.stderr}`);
assert.equal(child.stdout, argument);

// MCP uses cross-spawn on Linux too; round-trip a real stdio message through it.
const { StdioTransport } = await import(
  pathToFileURL(path.join(path.dirname(mcpManifest), "dist/index.js")).href
);
const transport = new StdioTransport({
  command: process.execPath,
  args: [
    "--input-type=module",
    "-e",
    `import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { argument: process.argv[1], params: request.params } }));
}`,
    argument,
  ],
});
let mcpTimeout: ReturnType<typeof setTimeout> | undefined;
try {
  await transport.start();
  const response = new Promise<unknown>((resolve, reject) => {
    transport.onMessage(resolve);
    transport.onError(reject);
    mcpTimeout = setTimeout(() => reject(new Error("MCP stdio smoke test timed out")), 5_000);
  });
  const params = { text: "preserved JSON payload" };
  const [message] = await Promise.all([
    response,
    transport.send({ jsonrpc: "2.0", id: 1, method: "echo", params }),
  ]);
  assert.deepEqual(message, { jsonrpc: "2.0", id: 1, result: { argument, params } });
} finally {
  clearTimeout(mcpTimeout);
  await transport.close();
}

// These are Pi's model-scope glob semantics, not just direct minimatch calls.
const { resolveModelScopeFromModels } = await import(moduleUrl("core/model-resolver.js"));
const models = [
  { provider: "openai-codex", id: "gpt-example" },
  { provider: "openai", id: "gpt-other" },
  { provider: "anthropic", id: "claude-example" },
];
for (const [pattern, expected] of [
  ["OPENAI-CODEX/GPT-*:high", [models[0]]],
  ["{openai-codex,anthropic}/*:high", [models[0], models[2]]],
  ["gpt-*:high", [models[0], models[1]]],
] as const) {
  const result = resolveModelScopeFromModels([pattern], models);
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(
    result.scopedModels,
    expected.map((model) => ({ model, thinkingLevel: "high" })),
  );
}
assert.equal(resolveModelScopeFromModels(["missing/*"], models).diagnostics[0].code, "no-match");

const { loadExtensions } = await import(moduleUrl("core/extensions/loader.js"));
const extensionPaths = ["agents-postprocessor", "host-rpc", "token-usage"].map((name) =>
  fileURLToPath(new URL(`../extensions/${name}.ts`, import.meta.url)),
);
const loaded = await loadExtensions(extensionPaths, process.cwd());
assert.deepEqual(loaded.errors, []);
assert.equal(loaded.extensions.length, extensionPaths.length);

const { loadSkillsFromDir } = await import(moduleUrl("core/skills.js"));
const skillDirectory = fileURLToPath(new URL("../skills/host-git-commit/", import.meta.url));
const skills = loadSkillsFromDir({ dir: skillDirectory, source: "path" });
assert.deepEqual(skills.diagnostics, []);
assert.equal(skills.skills.length, 1);
assert.equal(skills.skills[0].name, "host-git-commit");
assert.equal(skills.skills[0].disableModelInvocation, false);

// Pi installs npm Undici's fetch and its environment-proxy dispatcher together.
// Only the local smoke server bypasses the ambient proxy, inside this process.
process.env.NO_PROXY = `${process.env.NO_PROXY ?? process.env.no_proxy ?? ""},127.0.0.1`;
process.env.no_proxy = process.env.NO_PROXY;
const { configureHttpDispatcher } = await import(moduleUrl("core/http-dispatcher.js"));
configureHttpDispatcher();
const undici = piRequire("undici");
assert.equal(globalThis.fetch, undici.fetch);
const server = createServer((_request, response) => {
  response.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
  response.end(gzipSync(JSON.stringify({ ok: true })));
});
try {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const response = await fetch(`http://127.0.0.1:${address.port}`, {
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
} finally {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await undici.getGlobalDispatcher().close();
}
console.log(
  "Pi runtime: patched dependencies, process spawning, MCP stdio, model globs, extensions, skills, and HTTP transport OK",
);
