import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { copyCodexKit } from "./helpers/codex-kit.mts";

// Run the same tests against the image's installed packages without modifying them.
const root = path.resolve(
  process.env.SBX_PI_CLI_TEST_RUNTIME ?? fileURLToPath(new URL("../", import.meta.url)),
);
const kit = path.resolve(
  process.env.SBX_PI_CLI_TEST_KIT ?? fileURLToPath(new URL("../", import.meta.url)),
);
const modules = path.join(root, "node_modules");
const { openaiCodexProvider } = await import(
  pathToFileURL(path.join(modules, "@earendil-works/pi-ai/dist/providers/openai-codex.js")).href
);
const model = openaiCodexProvider().getModels()[0].id as string;
const source = [
  "# Docker Sandbox",
  "This is a Docker Sandbox with Docker access and passwordless sudo.",
  "Offline fixture environment instructions.",
].join("\n");

interface Trace {
  type: string;
  mode?: string;
  hasUI?: boolean;
  ready?: boolean;
  provider?: string;
  model?: string;
  transport?: string;
  kind?: string;
}

function fixture(
  t: TestContext,
  options: {
    metadata?: string;
    transport?: string;
    status?: string;
    classify?: boolean;
    guestCredential?: boolean;
  } = {},
) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-pi-cli-proof-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const code = path.join(directory, "code");
  const home = path.join(directory, "home");
  const agentDir = path.join(home, ".pi", "agent");
  const cwd = path.join(directory, "workspace");
  for (const dir of [agentDir, cwd]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  copyCodexKit(code, modules, kit);
  const settings = {
    lastChangelogVersion: JSON.parse(
      fs.readFileSync(path.join(modules, "@earendil-works/pi-coding-agent/package.json"), "utf8"),
    ).version as string,
    transport: options.transport === "websocket" ? "websocket" : "sse",
    cacheWarming: "off",
    compaction: { enabled: false, keepRecentTokens: 0 },
    retry: { enabled: false },
  };
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify(settings));
  const auth =
    JSON.stringify({
      "unrelated-provider": { type: "api_key", key: "unrelated-nonsecret-test-marker" },
      ...(options.guestCredential
        ? {
            "openai-codex": {
              type: "oauth",
              access: "old-nonsecret-fixture",
              refresh: "must-not-refresh",
              expires: 1,
            },
          }
        : {}),
    }) + "\n";
  fs.writeFileSync(path.join(agentDir, "auth.json"), auth, { mode: 0o600 });
  if (options.classify) {
    fs.writeFileSync(path.join(cwd, "AGENTS.md"), source);
  }
  const trace = path.join(directory, "trace.jsonl");
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    PI_OFFLINE: "1",
    TERM: "xterm-256color",
    SBX_PI_PROOF_TRACE: trace,
    NODE_OPTIONS: `--import=${path.join(code, "tests/helpers/codex-placeholder-cli-preload.mts")}`,
    SBX_PI_CODEX_METADATA:
      options.metadata === "missing"
        ? ""
        : JSON.stringify({
            schemaVersion: 1,
            accountId: "probe-account-one",
            expiresAt: options.metadata === "expired" ? Date.now() - 1_000 : Date.now() + 60_000,
          }),
    SBX_PI_PROOF_TRANSPORT: options.transport ?? "sse",
    SBX_PI_PROOF_STATUS: options.status ?? "200",
  };
  const args = [
    "--agent-dir",
    agentDir,
    "--session-dir",
    path.join(directory, "sessions"),
    "--no-session",
    "--offline",
    "--no-extensions",
    "--no-mcp",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-context-files",
    "--no-tools",
  ];
  args.push("-e", path.join(code, "tests/helpers/codex-placeholder-cli-extension.ts"));
  const command = path.join(code, "scripts/container-entrypoint");
  const run = (extra: string[]) =>
    spawnSync(command, [...args, ...extra], {
      cwd,
      env,
      input: "",
      encoding: "utf8",
      timeout: 20_000,
      maxBuffer: 1_048_576,
    });
  const readTrace = () =>
    fs.existsSync(trace)
      ? fs
          .readFileSync(trace, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Trace)
      : [];
  const assertIsolated = (classified = options.classify ?? false) => {
    assert.equal(
      fs.readFileSync(path.join(agentDir, "auth.json"), "utf8"),
      auth,
      "no Codex credentials stored; unrelated fixture entry unchanged",
    );
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8")),
      settings,
      "fixture settings unchanged",
    );
    assert.equal(
      fs.existsSync(path.join(directory, "sessions")),
      classified,
      "only classifier skills may be written outside the in-memory session",
    );
    assert.equal(
      readTrace().some((event) => event.type === "blocked-network"),
      false,
      "no real network attempted",
    );
  };
  return { directory, cwd, env, command, args, trace, run, readTrace, assertIsolated };
}

for (const mode of ["print", "json"] as const) {
  for (const transport of ["sse", "websocket"] as const) {
    test(`production ${mode} entrypoint classifies and answers over ${transport}, preserving caller model`, (t) => {
      const f = fixture(t, { transport, classify: true });
      const result = f.run([
        ...(mode === "print" ? ["--print"] : ["--mode", "json"]),
        "--model",
        model,
        "offline conversation marker",
      ]);
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stderr + result.stdout);
      const trace = f.readTrace();
      const startup = trace.find((event) => event.type === "startup")!;
      assert.equal(startup.mode, mode);
      assert.equal(startup.hasUI, false);
      assert.equal(startup.ready, true, "no test-driven refresh, delay or readiness retry");
      assert.equal(startup.provider, "openai-codex");
      assert.equal(startup.model, model);
      const requests = trace.filter((event) => event.type === "request");
      assert.deepEqual(
        requests.map((event) => event.kind),
        ["classifier", "conversation"],
      );
      const beforeAgent = trace.find((event) => event.type === "before-agent")!;
      assert.ok(trace.indexOf(requests[0]) < trace.indexOf(beforeAgent));
      for (const request of requests) {
        assert.equal(request.transport, transport);
        assert.equal(request.model, startup.model);
      }
      assert.ok(trace.find((event) => event.type === "before-agent")?.ready);
      assert.equal(trace.filter((event) => event.type === "settled").length, 1);
      assert.equal(
        fs
          .readFileSync(
            path.join(f.directory, "sessions/skills/proof-environment/SKILL.md"),
            "utf8",
          )
          .endsWith(`${source.split("\n")[2]}\n`),
        true,
      );
      const backups = fs.readdirSync(path.join(f.cwd, ".sbx-kit-pi/agents"));
      assert.equal(
        fs.readFileSync(
          path.join(f.cwd, ".sbx-kit-pi/agents", backups[0], "AGENTS.original.md"),
          "utf8",
        ),
        source,
      );
      if (mode === "print") {
        assert.equal(result.stdout.trim(), "offline ok");
      } else {
        const events = result.stdout
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        assert.equal(events[0].type, "session");
        const assistant = events.filter(
          (event) => event.type === "message_end" && event.message.role === "assistant",
        );
        assert.equal(assistant.length, 1, "classification is not a conversation turn");
        assert.equal(assistant[0].message.provider, "openai-codex");
        assert.equal(assistant[0].message.stopReason, "stop");
        assert.ok(!JSON.stringify(events).includes("submit_agents_classification"));
      }
      f.assertIsolated();
    });
  }
}

test("actual print CLI rejects an upstream 401 without falling back to guest credentials", (t) => {
  const f = fixture(t, { status: "401" });
  const result = f.run(["--print", "--model", `openai-codex/${model}`, "offline prompt"]);
  assert.equal(result.status, 1, result.stderr + result.stdout);
  assert.match(result.stderr, /offline authentication rejected/);
  assert.equal(f.readTrace().filter((event) => event.type === "request").length, 1);
  f.assertIsolated();
});

for (const options of [
  { metadata: "missing" },
  { metadata: "expired" },
  { guestCredential: true },
]) {
  test(`production entrypoint refuses unsafe auth before Pi starts: ${JSON.stringify(options)}`, (t) => {
    const f = fixture(t, { classify: true, ...options });
    const result = f.run(["--print", "offline prompt"]);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      options.guestCredential
        ? /Existing guest Codex credential refused/
        : /Missing or expired Codex metadata/,
    );
    assert.equal(
      f
        .readTrace()
        .some((event) => ["startup", "request", "upgrade", "blocked-network"].includes(event.type)),
      false,
    );
    assert.equal(fs.readFileSync(path.join(f.cwd, "AGENTS.md"), "utf8"), source);
    assert.equal(fs.existsSync(path.join(f.cwd, ".sbx-kit-pi")), false);
    f.assertIsolated(false);
  });
}

const terminal = `
import fcntl, json, os, pty, select, signal, struct, subprocess, sys, termios, time
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 120, 0, 0))
child = subprocess.Popen(sys.argv[2:], stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
os.close(slave)
compacting = False
quitting = False
deadline = time.monotonic() + 20
def interrupted(signum, frame):
    raise InterruptedError('offline CLI terminal interrupted')
signal.signal(signal.SIGTERM, interrupted)
signal.signal(signal.SIGINT, interrupted)
try:
    while True:
        if time.monotonic() > deadline:
            raise TimeoutError('offline CLI terminal timed out')
        if os.path.exists(sys.argv[1]):
            with open(sys.argv[1]) as trace:
                events = [json.loads(line) for line in trace if line.endswith('\\n')]
            if not compacting and any(e['type'] == 'settled' for e in events):
                os.write(master, b'/compact\\r')
                compacting = True
            if not quitting and any(e['type'] == 'compacted' for e in events):
                os.write(master, b'/quit\\r')
                quitting = True
        ready, _, _ = select.select([master], [], [], 0.05)
        if not ready:
            continue
        try:
            data = os.read(master, 65536)
        except OSError:
            break
        if not data:
            break
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()
    sys.exit(child.wait(timeout=3))
finally:
    if child.poll() is None:
        os.killpg(child.pid, signal.SIGTERM)
        try:
            child.wait(timeout=2)
        except subprocess.TimeoutExpired:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()
    os.close(master)
`;

test("actual TUI CLI starts ready, classifies, answers, and runs typed /compact through one registration", (t) => {
  if (spawnSync("python3", ["-c", "import pty"]).status !== 0) {
    t.skip("Python pty is required for actual TUI startup");
    return;
  }
  const f = fixture(t, { transport: "websocket", classify: true });
  const result = spawnSync(
    "python3",
    [
      "-c",
      terminal,
      f.trace,
      f.command,
      ...f.args,
      "--model",
      `openai-codex/${model}`,
      "offline conversation marker",
    ],
    {
      cwd: f.cwd,
      env: f.env,
      input: "",
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 1_048_576,
    },
  );
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const trace = f.readTrace();
  const startup = trace.find((event) => event.type === "startup")!;
  assert.equal(startup.mode, "tui");
  assert.equal(startup.hasUI, true);
  assert.equal(startup.ready, true);
  assert.equal(startup.model, model);
  assert.ok(trace.find((event) => event.type === "before-compact")?.ready);
  assert.equal(trace.filter((event) => event.type === "compacted").length, 1);
  assert.equal(trace.at(-1)?.type, "shutdown");
  const requests = trace.filter((event) => event.type === "request");
  assert.deepEqual(
    requests.map((event) => event.kind),
    ["classifier", "conversation", "conversation"],
  );
  for (const request of requests) {
    assert.equal(request.model, model);
    assert.equal(request.transport, "websocket");
  }
  f.assertIsolated();
});
