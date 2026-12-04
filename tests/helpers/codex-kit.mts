// Copy production entrypoint/modules unchanged into an isolated fixture layout.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function copyCodexKit(directory: string, modules: string, kit: string) {
  for (const dir of [
    "scripts",
    "extensions",
    "runtime",
    "tests/helpers",
    "skills/host-git-commit",
  ]) {
    fs.mkdirSync(path.join(directory, dir), { recursive: true });
  }
  for (const target of ["node_modules", "runtime/node_modules"]) {
    fs.symlinkSync(modules, path.join(directory, target), "dir");
  }
  fs.writeFileSync(path.join(directory, "package.json"), '{"type":"module"}\n');
  for (const name of [
    "container-entrypoint",
    "codex-guest-start.mts",
    "codex-placeholder-provider.mts",
    "codex-credential-metadata.mts",
    "runtime-validation.mts",
    "host-rpc-protocol.mts",
  ]) {
    fs.copyFileSync(path.join(kit, "scripts", name), path.join(directory, "scripts", name));
  }
  for (const name of [
    "codex-auth.ts",
    "agents-postprocessor.ts",
    "host-rpc.ts",
    "token-usage.ts",
  ]) {
    fs.copyFileSync(path.join(kit, "extensions", name), path.join(directory, "extensions", name));
  }
  fs.copyFileSync(
    path.join(kit, "skills/host-git-commit/SKILL.md"),
    path.join(directory, "skills/host-git-commit/SKILL.md"),
  );
  for (const name of [
    "codex-placeholder",
    "codex-placeholder-cli-preload",
    "codex-placeholder-cli-extension",
  ]) {
    fs.copyFileSync(
      fileURLToPath(new URL(`./${name}.mts`, import.meta.url)),
      path.join(
        directory,
        "tests/helpers",
        `${name}${name.endsWith("extension") ? ".ts" : ".mts"}`,
      ),
    );
  }
}
