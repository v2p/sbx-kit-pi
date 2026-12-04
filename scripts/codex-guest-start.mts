// Preflight before Pi can load/refresh an old guest credential. No writes or networking.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { codexCredentialMetadata, codexService } from "./codex-credential-metadata.mts";
import { isObject } from "./runtime-validation.mts";

class GuestStartupError extends Error {}

try {
  let metadata: unknown;
  try {
    metadata = JSON.parse(process.env.SBX_PI_CODEX_METADATA ?? "");
  } catch {
    /* Missing/invalid handoff. */
  }
  if (!codexCredentialMetadata(metadata)) {
    throw new GuestStartupError(
      "Missing or expired Codex metadata; synchronize via sbx-pi on the host",
    );
  }
  const runtime = new URL(
    "../runtime/node_modules/@earendil-works/pi-coding-agent/dist/",
    import.meta.url,
  );
  // Use Pi's own argument handling, including --agent-dir and its environment override.
  const { applyAgentDirArg } = await import(new URL("cli/agent-dir-arg.js", runtime).href);
  const parsed = applyAgentDirArg(process.argv.slice(2));
  if (parsed.kind !== "ok") {
    throw new GuestStartupError("Invalid Pi --agent-dir argument");
  }
  const { getAgentDir } = await import(new URL("config.js", runtime).href);
  const authFile = path.join(getAgentDir(), "auth.json");
  try {
    const fd = fs.openSync(
      authFile,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > 1_048_576) {
        throw new Error();
      }
      const auth: unknown = JSON.parse(fs.readFileSync(fd, "utf8"));
      if (!isObject(auth)) {
        throw new Error();
      }
      if (Object.hasOwn(auth, codexService)) {
        console.error(
          "Existing guest Codex credential refused. Preserve user data and explicitly remove only that record or approve sandbox recreation; nothing was deleted.",
        );
        process.exit(1);
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if (!isObject(error) || error.code !== "ENOENT") {
      throw new GuestStartupError(
        "Guest authentication file could not be checked safely; unchanged",
      );
    }
  }
  process.argv = [process.execPath, fileURLToPath(new URL("cli.js", runtime)), ...parsed.args];
  await import(new URL("cli.js", runtime).href);
} catch (error) {
  // Do not forward arbitrary parser/CLI errors, which may contain private input.
  console.error(
    error instanceof GuestStartupError
      ? error.message
      : "Codex guest startup failed; private details withheld",
  );
  process.exitCode = 1;
}
