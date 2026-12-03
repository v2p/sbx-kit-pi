// Nonsecret handoff schema. This module never reads Codex credentials.
import { isObject } from "./runtime-validation.mts";

export const codexService = "openai-codex";

export interface CodexCredentialMetadata {
  schemaVersion: 1;
  accountId: string;
  expiresAt: number;
}

export function codexCredentialMetadata(
  value: unknown,
  now = Date.now(),
): CodexCredentialMetadata | undefined {
  if (
    !isObject(value) ||
    Object.keys(value).sort().join(",") !== "accountId,expiresAt,schemaVersion" ||
    value.schemaVersion !== 1 ||
    typeof value.accountId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/.test(value.accountId) ||
    typeof value.expiresAt !== "number" ||
    !Number.isSafeInteger(value.expiresAt) ||
    !Number.isFinite(now) ||
    Math.floor(value.expiresAt / 1000) <= Math.floor(now / 1000)
  ) {
    return undefined;
  }
  return { schemaVersion: 1, accountId: value.accountId, expiresAt: value.expiresAt };
}
