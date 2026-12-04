// Pi's bearer adapter only. Docker owns substitution; built-in transports stay intact.
import type { Provider } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { codexCredentialMetadata } from "./codex-credential-metadata.mts";

export interface PlaceholderMetadata {
  accountId: string;
  expiresAt: number;
}

const source = "Docker-managed Codex OAuth";

export function placeholderProvider(
  readMetadata: () => PlaceholderMetadata | undefined,
  now: () => number = Date.now,
): Provider {
  const builtin = builtinProviders().find((provider) => provider.id === "openai-codex");
  if (!builtin) {
    throw new Error("The built-in Codex provider is required");
  }
  const metadata = () => {
    const value = readMetadata();
    return value ? codexCredentialMetadata({ schemaVersion: 1, ...value }, now()) : undefined;
  };
  return {
    ...builtin,
    // Pi calls this auth method "apiKey"; it is only its bearer interface.
    // The provider, subscription endpoint, catalog and stream implementations stay Codex.
    // No OAuth credential/login/refresh implementation or secret is installed here.
    auth: {
      apiKey: {
        name: source,
        async check({ credential, signal }) {
          signal.throwIfAborted();
          return !credential && metadata() ? { type: "api_key", source } : undefined;
        },
        async resolve({ credential, signal }) {
          signal.throwIfAborted();
          const value = !credential ? metadata() : undefined;
          if (!value) {
            return undefined;
          }
          const encode = (value: unknown) =>
            Buffer.from(JSON.stringify(value)).toString("base64url");
          const payload = {
            "https://api.openai.com/auth": { chatgpt_account_id: value.accountId },
            exp: Math.floor(value.expiresAt / 1000),
            sbx_pi_placeholder: true,
          };
          return {
            auth: { apiKey: `${encode({ alg: "none", typ: "JWT" })}.${encode(payload)}.` },
            source,
          };
        },
      },
    },
  };
}
