import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { Api, Context, Model, ModelsSimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import agentsPostprocessor from "../extensions/agents-postprocessor.ts";
import { extensionHarness } from "./helpers/extension-harness.mts";
import { placeholderFixture, responseEvents } from "./helpers/codex-placeholder.mts";

const source = [
  "# Docker Sandbox",
  "This is a Docker Sandbox with Docker access and passwordless sudo.",
  "",
  "## Environment persistence",
  "Preserve `$PATH` in `/etc/sandbox-persistent.sh`.",
  "",
  "## Generic advice",
  "Write clean, readable code.",
  "",
].join("\n");

function classification() {
  return {
    always: [{ startLine: 1, endLine: 3 }],
    onDemand: [
      {
        name: "sandbox-environment",
        description: "Load when persisting environment variables or PATH.",
        ranges: [{ startLine: 4, endLine: 6 }],
      },
    ],
    drop: [{ reason: "Generic development guidance", ranges: [{ startLine: 7, endLine: 9 }] }],
  };
}

function submission(parameters: unknown = classification()) {
  return {
    stopReason: "toolUse",
    content: [
      {
        type: "toolCall",
        id: "classification",
        name: "submit_agents_classification",
        arguments: parameters,
      },
    ],
  };
}

function deferredReply() {
  let resolve!: (reply: ReturnType<typeof submission>) => void;
  const promise = new Promise<ReturnType<typeof submission>>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

interface Request {
  model: unknown;
  context: Context;
  options: ModelsSimpleStreamOptions;
}

function snapshot(directory: string) {
  return fs
    .readdirSync(directory, { recursive: true, encoding: "utf8" })
    .sort()
    .map((relative) => {
      const file = path.join(directory, relative);
      const stat = fs.statSync(file);
      return [relative, stat.mode, stat.isFile() ? fs.readFileSync(file, "utf8") : null];
    });
}

function fixture(t: TestContext, active?: { model: Model<Api>; registry: ModelRegistry }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-agents-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const cwd = path.join(directory, "workspace", "repo");
  const agentsFile = path.join(directory, "workspace", "AGENTS.md");
  const sessions = path.join(directory, "sessions");
  const skills = path.join(sessions, "skills");
  const skillFile = path.join(skills, "sandbox-environment", "SKILL.md");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(path.join(skills, "stale"), { recursive: true });
  fs.writeFileSync(path.join(skills, "stale", "SKILL.md"), "previous generated skill\n");
  fs.writeFileSync(agentsFile, source, { mode: 0o640 });

  const requests: Request[] = [];
  const notifications: { message: string; type: string }[] = [];
  const errors: string[] = [];
  t.mock.method(console, "error", (message: string) => errors.push(message));
  const state = {
    authenticated: true,
    respond: (_request: Request): unknown => submission(),
  };
  const model = active?.model ?? { provider: "session-provider", id: "selected-model" };
  const context = {
    cwd,
    model: model as typeof model | undefined,
    signal: undefined as AbortSignal | undefined,
    modelRegistry: active?.registry ?? {
      hasConfiguredAuth: () => state.authenticated,
      streamSimple: (model: unknown, context: Context, options: ModelsSimpleStreamOptions) => {
        const request = { model, context, options };
        requests.push(request);
        return { result: () => state.respond(request) };
      },
    },
    ui: {
      notify: (message: string, type: string) => notifications.push({ message, type }),
    },
  };
  const load = () => {
    const original = process.argv;
    try {
      process.argv = [process.execPath, "pi", "--session-dir", sessions];
      return extensionHarness(agentsPostprocessor);
    } finally {
      process.argv = original;
    }
  };
  const cacheDirectory = () => {
    const parent = path.join(path.dirname(agentsFile), ".sbx-kit-pi", "agents");
    const entries = fs.readdirSync(parent);
    assert.equal(entries.length, 1);
    return path.join(parent, entries[0]);
  };
  return {
    ...load(),
    load,
    state,
    context,
    model,
    directory,
    agentsFile,
    skills,
    skillFile,
    requests,
    notifications,
    errors,
    cacheDirectory,
  };
}

test("classification uses the active registry with an isolated request and preserves source verbatim", async (t) => {
  const f = fixture(t);
  await f.handlers.session_start({ reason: "startup" }, f.context);
  assert.deepEqual(f.errors, []);
  assert.equal(f.requests.length, 1);
  const request = f.requests[0];
  assert.equal(request.model, f.model);
  assert.equal(request.context.messages.length, 1);
  assert.equal(request.context.messages[0].role, "user");
  assert.deepEqual(request.context.messages[0].content, [
    {
      type: "text",
      text: `Classify this AGENTS.md source:\n\n${source
        .split("\n")
        .map((line, index) => `${index + 1}: ${JSON.stringify(line)}`)
        .join("\n")}`,
    },
  ]);
  assert.match(request.context.systemPrompt!, /ALWAYS/);
  assert.deepEqual(
    request.context.tools?.map((tool) => tool.name),
    ["submit_agents_classification"],
  );
  assert.equal(request.options.reasoning, "max");
  assert.equal(request.options.cacheRetention, "none");
  assert.equal(request.options.disableContinuation, true);
  assert.ok(request.options.sessionId);
  assert.equal(f.tools.length, 0, "the submission schema is not an executable session tool");

  const slim = fs.readFileSync(f.agentsFile, "utf8");
  assert.match(slim, /Docker access and passwordless sudo/);
  assert.match(slim, /`sandbox-environment`: Load when persisting/);
  assert.doesNotMatch(slim, /## Environment persistence|Generic advice|Write clean/);
  assert.ok(
    fs.readFileSync(f.skillFile, "utf8").endsWith(`${source.split("\n").slice(3, 5).join("\n")}\n`),
  );
  assert.deepEqual(fs.readdirSync(f.skills), ["sandbox-environment"]);
  assert.deepEqual(f.handlers.resources_discover(), { skillPaths: [f.skills] });
  assert.equal(fs.statSync(f.agentsFile).mode & 0o777, 0o640);
  const cache = f.cacheDirectory();
  assert.equal(fs.readFileSync(path.join(cache, "AGENTS.original.md"), "utf8"), source);
  for (const file of ["AGENTS.original.md", "classification.json", "state.json"]) {
    assert.equal(fs.statSync(path.join(cache, file)).mode & 0o777, 0o600);
  }
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(cache, "classification.json"), "utf8")),
    classification(),
  );
  assert.deepEqual(
    await f.handlers.before_agent_start({ systemPrompt: `Before\n${source}\nAfter` }, f.context),
    { systemPrompt: `Before\n${slim}\nAfter` },
  );
  assert.equal(f.requests.length, 1);
});

test("a cache hit regenerates skills without a selected model or authentication", async (t) => {
  const f = fixture(t);
  await f.handlers.session_start({ reason: "startup" }, f.context);
  const skill = fs.readFileSync(f.skillFile, "utf8");
  fs.rmSync(f.skills, { recursive: true });
  f.context.model = undefined;
  f.state.authenticated = false;
  const { handlers } = f.load();
  await handlers.session_start({ reason: "startup" }, f.context);
  assert.deepEqual(f.errors, []);
  assert.equal(f.requests.length, 1);
  assert.equal(fs.readFileSync(f.skillFile, "utf8"), skill);
});

test("changed source is reclassified and a stale prompt hash uses the original backup", async (t) => {
  const f = fixture(t);
  await f.handlers.session_start({ reason: "startup" }, f.context);
  const changed = source.replace("Write clean, readable code.", "Use consistent names.");
  fs.writeFileSync(f.agentsFile, changed);
  await f.load().handlers.session_start({ reason: "startup" }, f.context);
  assert.equal(f.requests.length, 2);
  assert.match(JSON.stringify(f.requests[1].context.messages), /Use consistent names/);
  const stateFile = path.join(f.cacheDirectory(), "state.json");
  const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  state.promptHash = "stale";
  fs.writeFileSync(stateFile, JSON.stringify(state));
  await f.load().handlers.session_start({ reason: "startup" }, f.context);
  assert.deepEqual(f.errors, []);
  assert.equal(f.requests.length, 3);
  assert.deepEqual(
    f.requests[2].context.messages[0].content,
    f.requests[1].context.messages[0].content,
  );
});

test("classification waits for a selected authenticated model and retries through lifecycle hooks", async (t) => {
  const f = fixture(t);
  const before = snapshot(f.directory);
  f.context.model = undefined;
  await f.handlers.session_start({ reason: "startup" }, f.context);
  f.context.model = { provider: "unknown", id: "unknown" };
  await f.handlers.model_select({}, f.context);
  f.context.model = f.model;
  f.state.authenticated = false;
  await f.handlers.model_select({}, f.context);
  await f.handlers.before_agent_start({ systemPrompt: source }, f.context);
  assert.equal(f.requests.length, 0);
  assert.equal(f.notifications.length, 1);
  assert.deepEqual(snapshot(f.directory), before);
  f.state.authenticated = true;
  f.context.model = { provider: "new-session-provider", id: "new-selected-model" };
  await f.handlers.before_agent_start({ systemPrompt: source }, f.context);
  assert.deepEqual(f.errors, []);
  assert.equal(f.requests[0].model, f.context.model);
  assert.ok(fs.existsSync(f.skillFile));
});

test("invalid classifications leave all guidance, skills, and cache files unchanged", async (t) => {
  const valid = classification();
  const skill = valid.onDemand[0];
  const cases: Array<[string, unknown]> = [
    ["missing fields", {}],
    ["null", null],
    ["wrong collection type", { ...valid, always: "1-3" }],
    ["empty skill ranges", { ...valid, onDemand: [{ ...skill, ranges: [] }] }],
    ["noninteger range", { ...valid, always: [{ startLine: 1.5, endLine: 3 }] }],
    ["out-of-range", { ...valid, always: [{ startLine: 1, endLine: 10 }] }],
    ["reversed range", { ...valid, always: [{ startLine: 3, endLine: 1 }] }],
    ["missing line", { ...valid, always: [{ startLine: 1, endLine: 2 }] }],
    ["overlapping lines", { ...valid, always: [{ startLine: 1, endLine: 4 }] }],
    ["unsafe skill name", { ...valid, onDemand: [{ ...skill, name: "../escape" }] }],
    ["duplicate skill", { ...valid, onDemand: [skill, skill] }],
    ["empty description", { ...valid, onDemand: [{ ...skill, description: " " }] }],
    ["overlong description", { ...valid, onDemand: [{ ...skill, description: "x".repeat(1025) }] }],
  ];
  for (const [name, parameters] of cases) {
    await t.test(name, async (t) => {
      const f = fixture(t);
      const before = snapshot(f.directory);
      f.state.respond = () => submission(parameters);
      await f.handlers.session_start({ reason: "startup" }, f.context);
      assert.deepEqual(snapshot(f.directory), before);
      assert.match(f.errors[0], /AGENTS.md classification failed:/);
    });
  }
});

test("incomplete, failed, or unexpected model replies cannot apply a classification", async (t) => {
  const reply = submission();
  const unexpected = {
    ...reply.content[0],
    name: "bash",
    arguments: { command: "touch forbidden" },
  };
  const cases = [
    { ...reply, content: [] },
    { ...reply, content: [unexpected] },
    { ...reply, content: [...reply.content, unexpected] },
    { ...reply, content: [...reply.content, ...reply.content] },
    ...["stop", "length", "error", "aborted"].map((stopReason) => ({ ...reply, stopReason })),
  ];
  for (const [index, response] of cases.entries()) {
    await t.test(`reply ${index + 1}`, async (t) => {
      const f = fixture(t);
      const before = snapshot(f.directory);
      f.state.respond = () => response;
      await f.handlers.session_start({ reason: "startup" }, f.context);
      assert.deepEqual(snapshot(f.directory), before);
      assert.match(f.errors[0], /AGENTS.md classification failed:/);
    });
  }
});

test("provider errors preserve files and permit a subsequent retry", async (t) => {
  const f = fixture(t);
  const before = snapshot(f.directory);
  f.state.respond = () => {
    throw new Error("provider unavailable");
  };
  await f.handlers.session_start({ reason: "startup" }, f.context);
  assert.match(f.errors[0], /provider unavailable/);
  assert.deepEqual(snapshot(f.directory), before);
  f.state.respond = () => submission();
  await f.handlers.model_select({}, f.context);
  assert.equal(f.requests.length, 2);
  assert.ok(fs.existsSync(f.skillFile));
});

test("concurrent lifecycle hooks share one classification request", async (t) => {
  const f = fixture(t);
  const reply = deferredReply();
  f.state.respond = () => reply.promise;
  const startup = f.handlers.session_start({ reason: "startup" }, f.context);
  const selection = f.handlers.model_select({}, f.context);
  const prompt = f.handlers.before_agent_start({ systemPrompt: source }, f.context);
  assert.equal(f.requests.length, 1);
  reply.resolve(submission());
  await Promise.all([startup, selection]);
  assert.deepEqual(await prompt, { systemPrompt: fs.readFileSync(f.agentsFile, "utf8") });
  assert.deepEqual(f.errors, []);
});

test("turn cancellation and session shutdown abort requests and discard even late valid results", async (t) => {
  for (const reason of ["turn", "shutdown"]) {
    await t.test(reason, async (t) => {
      const f = fixture(t);
      const before = snapshot(f.directory);
      const controller = new AbortController();
      f.context.signal = controller.signal;
      const reply = deferredReply();
      f.state.respond = () => reply.promise;
      const processing = f.handlers.before_agent_start({ systemPrompt: source }, f.context);
      if (reason === "turn") {
        controller.abort();
      } else {
        await f.handlers.session_shutdown({ reason: "quit" }, f.context);
      }
      assert.equal(f.requests[0].options.signal?.aborted, true);
      reply.resolve(submission());
      await processing;
      assert.deepEqual(snapshot(f.directory), before);
      assert.deepEqual(f.errors, []);
      if (reason === "turn") {
        f.context.signal = undefined;
        f.state.respond = () => submission();
        await f.handlers.before_agent_start({ systemPrompt: source }, f.context);
        assert.ok(fs.existsSync(f.skillFile));
        assert.notEqual(f.requests[1].options.sessionId, f.requests[0].options.sessionId);
      }
    });
  }
});

test("edits made during classification are not overwritten", async (t) => {
  const f = fixture(t);
  const reply = deferredReply();
  f.state.respond = () => reply.promise;
  const processing = f.handlers.session_start({ reason: "startup" }, f.context);
  fs.writeFileSync(
    f.agentsFile,
    source.replace("Write clean, readable code.", "User's new guidance."),
  );
  const edited = snapshot(f.directory);
  reply.resolve(submission());
  await processing;
  assert.deepEqual(snapshot(f.directory), edited);
  assert.match(f.errors[0], /changed during classification/);
});

test("ordinary repository instructions are not classified", async (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.agentsFile, "# Project instructions\nKeep this intact.\n");
  const before = snapshot(f.directory);
  await f.handlers.session_start({ reason: "startup" }, f.context);
  assert.equal(f.requests.length, 0);
  assert.deepEqual(snapshot(f.directory), before);
});

for (const transport of ["websocket", "sse-fallback"] as const) {
  test(`classification uses the real placeholder-backed registry and built-in ${transport}, without conversation state`, async (t) => {
    const proxy = await placeholderFixture(t);
    proxy.state.websocketFailure = transport === "sse-fallback";
    proxy.state.events = responseEvents({
      name: "submit_agents_classification",
      arguments: classification(),
    });
    const f = fixture(t, { model: proxy.model, registry: proxy.registry });
    const direct = t.mock.method(proxy.registry, "streamSimple");
    await f.handlers.session_start({ reason: "startup" }, f.context);
    assert.deepEqual(f.errors, []);
    assert.equal(f.requests.length, 0, "the stub registry was not used");
    assert.equal(direct.mock.calls.length, 1);
    const [selected, context, options] = direct.mock.calls[0].arguments;
    assert.equal(selected, proxy.model);
    assert.equal(context.messages.length, 1);
    assert.equal(options?.cacheRetention, "none");
    assert.equal(options?.disableContinuation, true);
    assert.ok(options?.sessionId);
    assert.equal(f.tools.length, 0, "the classification schema is not an executable agent tool");
    assert.equal(proxy.requests.length, 1, "exactly one completed transport request");
    const request = proxy.requests[0];
    assert.equal(request.transport, transport === "websocket" ? "websocket" : "sse");
    assert.equal(request.headers.get("chatgpt-account-id"), "probe-account-one");
    assert.match(request.headers.get("authorization")!, /^Bearer [^.]+\.[^.]+\.$/);
    assert.equal(request.payload.model, proxy.model.id);
    assert.equal(request.payload.prompt_cache_key, undefined);
    assert.equal(request.payload.previous_response_id, undefined);
    // Built-in models can declare tools at top level or in additional_tools input items.
    const declarations = [...((request.payload.tools ?? []) as unknown[])];
    for (const item of request.payload.input as { type: string; tools?: unknown[] }[]) {
      if (item.type === "additional_tools") {
        declarations.push(...(item.tools ?? []));
      }
    }
    assert.equal(declarations.length, 1);
    assert.match(JSON.stringify(declarations), /submit_agents_classification/);
    const cache = f.cacheDirectory();
    assert.equal(fs.readFileSync(path.join(cache, "AGENTS.original.md"), "utf8"), source);
    const slim = fs.readFileSync(f.agentsFile, "utf8");
    assert.match(slim, /`sandbox-environment`/);
    assert.ok(
      fs
        .readFileSync(f.skillFile, "utf8")
        .endsWith(`${source.split("\n").slice(3, 5).join("\n")}\n`),
    );
    // Real auth can disappear after success; cache regeneration still needs no request.
    proxy.state.metadata = undefined;
    await proxy.registry.refresh({ allowNetwork: false });
    f.context.model = undefined;
    fs.rmSync(f.skills, { recursive: true });
    await f.load().handlers.session_start({ reason: "startup" }, f.context);
    assert.ok(fs.existsSync(f.skillFile));
    assert.equal(direct.mock.calls.length, 1);
    assert.deepEqual(await proxy.runtime.listCredentials(), []);
  });
}

test("placeholder-backed classification defers without metadata and retries on real registry readiness", async (t) => {
  const proxy = await placeholderFixture(t);
  const metadata = proxy.state.metadata;
  proxy.state.metadata = undefined;
  await proxy.registry.refresh({ allowNetwork: false });
  const f = fixture(t, { model: proxy.model, registry: proxy.registry });
  const before = snapshot(f.directory);
  await f.handlers.session_start({ reason: "startup" }, f.context);
  assert.equal(proxy.requests.length, 0);
  assert.deepEqual(snapshot(f.directory), before);
  proxy.state.metadata = metadata;
  proxy.state.events = responseEvents({
    name: "submit_agents_classification",
    arguments: classification(),
  });
  await proxy.registry.refresh({ allowNetwork: false });
  await f.handlers.model_select({}, f.context);
  assert.deepEqual(f.errors, []);
  assert.ok(fs.existsSync(f.skillFile));
  assert.equal(proxy.requests.length, 1);
});

test("placeholder-backed classification preserves guidance on a built-in authentication error", async (t) => {
  const proxy = await placeholderFixture(t);
  proxy.state.websocketFailure = true;
  proxy.state.status = 401;
  const f = fixture(t, { model: proxy.model, registry: proxy.registry });
  const before = snapshot(f.directory);
  await f.handlers.session_start({ reason: "startup" }, f.context);
  assert.deepEqual(snapshot(f.directory), before);
  assert.match(f.errors[0], /offline authentication rejected/);
  assert.equal(proxy.requests.length, 1);
});
