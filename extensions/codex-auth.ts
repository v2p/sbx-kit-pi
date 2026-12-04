import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { placeholderProvider } from "../scripts/codex-placeholder-provider.mts";
import { codexCredentialMetadata } from "../scripts/codex-credential-metadata.mts";

export default function (pi: ExtensionAPI) {
  // Register even when metadata is missing: never restore guest OAuth as a fallback.
  pi.registerProvider(
    placeholderProvider(() => {
      try {
        return codexCredentialMetadata(JSON.parse(process.env.SBX_PI_CODEX_METADATA ?? ""));
      } catch {
        return undefined;
      }
    }),
  );
}
