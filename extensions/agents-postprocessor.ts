import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const CLASSIFIER_PROMPT = `For every instruction in the source, classify it as:

ALWAYS
Required before the agent can correctly reason about the sandbox,
or prevents a high-impact/recurrent mistake.

ON_DEMAND
Operational or troubleshooting information needed only for a
recognizable class of tasks. Move it to an Agent Skill.

DROP
Generic software-development guidance that the agent already knows,
or information that should be discovered from the repository itself.

Rules:
- Do not drop any Docker Sandbox-specific behavior.
- Preserve exact commands, paths, environment variables and error semantics.
- Prefer moving procedural explanations to skills rather than summarizing them.
- AGENTS.md must contain enough routing information for the model to know
  which skill to load and when.

Keep ALWAYS intentionally small. Normal environment persistence and PATH procedures,
login-shell recovery, Git/GitHub authentication, pushing and pull requests, and direct
versus clone workspace operation are recognizable task classes and belong in skills.
A short critical invariant may remain ALWAYS when violating it can break the sandbox;
move its explanation, examples, diagnosis, and recovery procedure to a skill.

Classify every numbered source line exactly once, including headings and blank lines.
Prefer 3–5 cohesive skills over many narrowly scoped skills: normally group related
networking procedures together and related Git/GitHub/workspace procedures together.
Use one concise sentence for each skill description, focused on when to load it.
Submit only line ranges through submit_agents_classification, then stop.`;

const RangeSchema = Type.Object({
  startLine: Type.Integer({ minimum: 1 }),
  endLine: Type.Integer({ minimum: 1 }),
});
type Range = Static<typeof RangeSchema>;

const ClassificationSchema = Type.Object({
  always: Type.Array(RangeSchema, { description: "Source line ranges classified as ALWAYS" }),
  onDemand: Type.Array(
    Type.Object({
      name: Type.String({
        description: "Agent Skill name using lowercase letters, digits, and hyphens",
      }),
      description: Type.String({
        description: "What the skill contains and exactly when it must be loaded",
      }),
      ranges: Type.Array(RangeSchema, { minItems: 1 }),
    }),
  ),
  drop: Type.Array(
    Type.Object({
      reason: Type.String({
        description: "Why these instructions are generic or repository-discoverable",
      }),
      ranges: Type.Array(RangeSchema, { minItems: 1 }),
    }),
  ),
});
type Classification = Static<typeof ClassificationSchema>;

const classifierTool = {
  name: "submit_agents_classification",
  description:
    "Submit the final, exhaustive line-range classification. Every source line must occur exactly once across ALWAYS, ON_DEMAND, and DROP. Call this tool as the final action.",
  parameters: ClassificationSchema,
};

interface ClassifiedSource extends Classification {
  lines: string[];
}

interface GeneratedFiles {
  slim: string;
  skills: Record<string, string>;
}

interface State {
  sourceHash: string;
  processedHash: string;
  promptHash: string;
}

const promptHash = hash(CLASSIFIER_PROMPT);

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function atomicWrite(file: string, content: string, mode = 0o644): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, content, { mode });
  fs.renameSync(temporary, file);
}

function findAgentsFile(workspace: string): string | undefined {
  let directory = path.resolve(workspace);
  while (true) {
    const candidate = path.join(directory, "AGENTS.md");
    if (
      fs.existsSync(candidate) &&
      fs
        .readFileSync(candidate, "utf8")
        .includes("This is a Docker Sandbox with Docker access and passwordless sudo.")
    ) {
      return candidate;
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      return undefined;
    }
    directory = parent;
  }
}

function statePaths(agentsFile: string) {
  const key = hash(fs.realpathSync(agentsFile)).slice(0, 16);
  const directory = path.join(path.dirname(agentsFile), ".sbx-kit-pi", "agents", key);
  return {
    state: path.join(directory, "state.json"),
    source: path.join(directory, "AGENTS.original.md"),
    classification: path.join(directory, "classification.json"),
  };
}

function validateRange(range: Range, lineCount: number, coverage: number[]): void {
  if (
    !Number.isInteger(range.startLine) ||
    !Number.isInteger(range.endLine) ||
    range.startLine < 1 ||
    range.endLine < range.startLine ||
    range.endLine > lineCount
  ) {
    throw new Error(`invalid line range ${range.startLine}-${range.endLine}`);
  }
  for (let line = range.startLine; line <= range.endLine; line++) {
    coverage[line - 1]++;
  }
}

function validateClassification(source: string, classification: unknown): ClassifiedSource {
  if (!Value.Check(ClassificationSchema, classification)) {
    throw new Error("invalid classification schema");
  }
  const lines = source.split("\n");
  const coverage = new Array(lines.length).fill(0);
  const names = new Set<string>();

  for (const range of classification.always) {
    validateRange(range, lines.length, coverage);
  }
  for (const skill of classification.onDemand) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.name) || skill.name.length > 64) {
      throw new Error(`invalid skill name: ${skill.name}`);
    }
    if (names.has(skill.name)) {
      throw new Error(`duplicate skill name: ${skill.name}`);
    }
    if (!skill.description.trim() || skill.description.length > 1024) {
      throw new Error(`invalid skill description: ${skill.name}`);
    }
    names.add(skill.name);
    for (const range of skill.ranges) {
      validateRange(range, lines.length, coverage);
    }
  }
  for (const dropped of classification.drop) {
    for (const range of dropped.ranges) {
      validateRange(range, lines.length, coverage);
    }
  }

  const invalid = coverage.flatMap((count, index) => (count === 1 ? [] : [index + 1]));
  if (invalid.length > 0) {
    throw new Error(`source lines must be classified exactly once: ${invalid.join(", ")}`);
  }
  return { ...classification, lines };
}

function extract(lines: string[], ranges: Range[]): string {
  return ranges
    .map(({ startLine, endLine }) => lines.slice(startLine - 1, endLine).join("\n"))
    .join("\n\n")
    .trim();
}

function render(classified: ClassifiedSource): GeneratedFiles {
  const always = extract(classified.lines, classified.always);
  const routing = classified.onDemand
    .map(({ name, description }) => `- \`${name}\`: ${description.trim()}`)
    .join("\n");
  const skills: Record<string, string> = {};
  for (const skill of classified.onDemand) {
    skills[skill.name] =
      `---\nname: ${skill.name}\ndescription: ${JSON.stringify(skill.description.trim())}\n---\n\n# ${skill.name}\n\n${extract(classified.lines, skill.ranges)}\n`;
  }
  return {
    slim: `# Docker Sandbox Guidance\n\n${always}\n\n## Load on demand\n\n${routing}\n`,
    skills,
  };
}

function writeSkills(skillsDirectory: string, skills: Record<string, string>): void {
  fs.rmSync(skillsDirectory, { recursive: true, force: true });
  for (const [name, content] of Object.entries(skills)) {
    atomicWrite(path.join(skillsDirectory, name, "SKILL.md"), content);
  }
}

function loadCache(
  agentsFile: string,
  skillsDirectory: string,
): { source: string; slim: string } | undefined {
  const files = statePaths(agentsFile);
  if (![files.state, files.source, files.classification].every(fs.existsSync)) {
    return undefined;
  }
  const state = JSON.parse(fs.readFileSync(files.state, "utf8")) as State;
  const current = fs.readFileSync(agentsFile, "utf8");
  if (state.promptHash !== promptHash || hash(current) !== state.processedHash) {
    return undefined;
  }
  const source = fs.readFileSync(files.source, "utf8");
  if (hash(source) !== state.sourceHash) {
    return undefined;
  }
  const classified = validateClassification(
    source,
    JSON.parse(fs.readFileSync(files.classification, "utf8")),
  );
  const generated = render(classified);
  writeSkills(skillsDirectory, generated.skills);
  return { source, slim: generated.slim };
}

function sourceToClassify(agentsFile: string): string {
  const files = statePaths(agentsFile);
  if (fs.existsSync(files.state) && fs.existsSync(files.source)) {
    const state = JSON.parse(fs.readFileSync(files.state, "utf8")) as State;
    const current = fs.readFileSync(agentsFile, "utf8");
    if (hash(current) === state.processedHash) {
      return fs.readFileSync(files.source, "utf8");
    }
  }
  return fs.readFileSync(agentsFile, "utf8");
}

function applyClassification(
  agentsFile: string,
  skillsDirectory: string,
  source: string,
  classification: unknown,
): { source: string; slim: string } {
  const generated = render(validateClassification(source, classification));
  const files = statePaths(agentsFile);
  atomicWrite(files.source, source, 0o600);
  atomicWrite(files.classification, `${JSON.stringify(classification, null, 2)}\n`, 0o600);
  writeSkills(skillsDirectory, generated.skills);
  atomicWrite(agentsFile, generated.slim, fs.statSync(agentsFile).mode & 0o777);
  atomicWrite(
    files.state,
    `${JSON.stringify({ sourceHash: hash(source), processedHash: hash(generated.slim), promptHash }, null, 2)}\n`,
    0o600,
  );
  return { source, slim: generated.slim };
}

function numberedSource(source: string): string {
  return source
    .split("\n")
    .map((line, index) => `${index + 1}: ${JSON.stringify(line)}`)
    .join("\n");
}

async function classify(
  source: string,
  model: NonNullable<ExtensionContext["model"]>,
  modelRegistry: ExtensionContext["modelRegistry"],
  signal: AbortSignal,
): Promise<unknown> {
  const response = await modelRegistry
    .streamSimple(
      model,
      {
        systemPrompt: CLASSIFIER_PROMPT,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: `Classify this AGENTS.md source:\n\n${numberedSource(source)}`,
              },
            ],
            timestamp: Date.now(),
          },
        ],
        tools: [classifierTool],
      },
      {
        reasoning: "max",
        signal,
        cacheRetention: "none",
        // Keep provider continuation state separate from the conversation.
        sessionId: randomUUID(),
        disableContinuation: true,
      },
    )
    .result();
  signal.throwIfAborted();
  if (response.stopReason !== "toolUse") {
    throw new Error(
      response.errorMessage ||
        `classifier stopped with ${response.stopReason} without a complete submission`,
    );
  }
  const calls = response.content.filter((block) => block.type === "toolCall");
  if (calls.length !== 1 || calls[0].name !== classifierTool.name) {
    throw new Error(`classifier must return exactly one ${classifierTool.name} call`);
  }
  // This is a data submission, not an executable agent tool.
  return calls[0].arguments;
}

export default function (pi: ExtensionAPI) {
  const sessionDirectory =
    argument("--session-dir") ?? path.join(os.homedir(), ".pi", "agent", "sessions");
  const skillsDirectory = path.join(sessionDirectory, "skills");
  let replacement: { source: string; slim: string } | undefined;
  let pending: Promise<{ source: string; slim: string } | undefined> | undefined;
  let authNoticeShown = false;
  const lifecycle = new AbortController();

  const notifyError = (ctx: ExtensionContext, error: unknown) => {
    const message = `AGENTS.md classification failed: ${(error as Error).message}`;
    console.error(message);
    ctx.ui.notify(message, "error");
  };

  const processAgentsFile = async (
    ctx: ExtensionContext,
  ): Promise<{ source: string; slim: string } | undefined> => {
    if (replacement) {
      return replacement;
    }
    const agentsFile = findAgentsFile(ctx.cwd);
    if (!agentsFile) {
      return undefined;
    }
    const cached = loadCache(agentsFile, skillsDirectory);
    if (cached) {
      return cached;
    }

    const model = ctx.model;
    if (!model?.provider || !model.id || model.provider === "unknown" || model.id === "unknown") {
      return undefined;
    }
    if (!ctx.modelRegistry.hasConfiguredAuth(model)) {
      if (!authNoticeShown) {
        ctx.ui.notify(
          "Docker Sandbox AGENTS.md classification needs host Codex synchronization via sbx-pi and model selection.",
          "info",
        );
        authNoticeShown = true;
      }
      return undefined;
    }

    const current = fs.readFileSync(agentsFile, "utf8");
    const source = sourceToClassify(agentsFile);
    const signal = AbortSignal.any([lifecycle.signal, ...(ctx.signal ? [ctx.signal] : [])]);
    ctx.ui.notify("Classifying Docker Sandbox AGENTS.md with Pi… this can take a minute.", "info");
    const progress = setTimeout(() => {
      ctx.ui.notify("Still classifying Docker Sandbox AGENTS.md…", "info");
    }, 30_000);
    try {
      signal.throwIfAborted();
      const classification = await classify(source, model, ctx.modelRegistry, signal);
      if (fs.readFileSync(agentsFile, "utf8") !== current) {
        throw new Error("AGENTS.md changed during classification; retry on the next prompt");
      }
      replacement = applyClassification(agentsFile, skillsDirectory, source, classification);
      ctx.ui.notify(
        "Docker Sandbox AGENTS.md classification complete; guidance moved to on-demand skills.",
        "info",
      );
      return replacement;
    } catch (error) {
      if (signal.aborted) {
        return undefined;
      }
      if (!ctx.modelRegistry.hasConfiguredAuth(model)) {
        ctx.ui.notify(
          "Docker Sandbox AGENTS.md classification needs host Codex synchronization via sbx-pi and model selection.",
          "info",
        );
        authNoticeShown = true;
        return undefined;
      }
      throw error;
    } finally {
      clearTimeout(progress);
    }
  };

  const ensureProcessed = (
    ctx: ExtensionContext,
  ): Promise<{ source: string; slim: string } | undefined> => {
    pending ??= processAgentsFile(ctx).finally(() => {
      pending = undefined;
    });
    return pending;
  };

  pi.on("session_start", async (event, ctx) => {
    if (event.reason === "reload") {
      return;
    }
    try {
      await ensureProcessed(ctx);
    } catch (error) {
      notifyError(ctx, error);
    }
  });

  pi.on("model_select", async (_event, ctx) => {
    try {
      await ensureProcessed(ctx);
    } catch (error) {
      notifyError(ctx, error);
    }
  });

  pi.on("session_shutdown", () => lifecycle.abort());
  pi.on("resources_discover", () => ({ skillPaths: [skillsDirectory] }));
  pi.on("before_agent_start", async (event, ctx) => {
    try {
      const processed = replacement ?? (await ensureProcessed(ctx));
      if (processed && event.systemPrompt.includes(processed.source)) {
        return { systemPrompt: event.systemPrompt.replace(processed.source, processed.slim) };
      }
    } catch (error) {
      notifyError(ctx, error);
    }
  });
}
