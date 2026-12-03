// Offline compatibility candidate only. Not loaded by the kit or installed image.
import type { Provider } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";

export interface PlaceholderMetadata {
  accountId: string;
  expiresAt: number;
}

const source = "Docker-managed Codex OAuth (offline proof)";

export function placeholderProvider(
  readMetadata: () => PlaceholderMetadata | undefined,
  now: () => number = Date.now,
): Provider {
  const builtin = builtinProviders().find((provider) => provider.id === "openai-codex");
  if (!builtin) {
    throw new Error("The built-in Codex provider is required for the offline proof");
  }
  const metadata = () => {
    const value = readMetadata();
    return value &&
      typeof value.accountId === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/.test(value.accountId) &&
      Number.isSafeInteger(value.expiresAt) &&
      Math.floor(value.expiresAt / 1000) > Math.floor(now() / 1000)
      ? value
      : undefined;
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
