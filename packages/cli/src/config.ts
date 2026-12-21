import { createHash } from "node:crypto";

export const VERSION = "0.4.0";
export const DEFAULT_ORIGIN = "https://mailmoth.dev";
export const MAIL_DOMAIN = "mailmoth.dev";
export const KEY_ENV = "MAILMOTH_API_KEY";
export const MCP_PROTOCOL = "2025-06-18";

/** What the server issues: `mm_live_` + 43 base62 characters. */
export const KEY_PATTERN = /^mm_live_[0-9A-Za-z]{43}$/;

/** The only part of a key that may be shown (the server's own `prefix`). */
export function keyPrefix(key: string): string {
  return `${key.slice(0, 12)}…`;
}

/** SHA-256 of a key in lowercase hex: all the server ever learns of a key made by `mailmoth login`. */
export function keyHash(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

/** The API origin: https only (a key never travels in clear text), except a loopback dev server. */
export function resolveOrigin(env: Record<string, string | undefined>): string {
  const raw = env.MAILMOTH_URL ?? DEFAULT_ORIGIN;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("MAILMOTH_URL is not a valid URL.");
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("MAILMOTH_URL must be https (http only for localhost).");
  }
  return url.origin;
}

/**
 * A key kept by `set-secret` (keychain or file) is only ever sent to DEFAULT_ORIGIN. Any other origin
 * (a custom MAILMOTH_URL / baseUrl) needs the key given explicitly, so a stored key cannot leak to it.
 */
export function mayUseStoredKey(origin: string): boolean {
  return origin === DEFAULT_ORIGIN;
}

/** For a non-default origin the only key source is the environment (an explicit choice by the caller). */
export function explicitEnvKey(env: Record<string, string | undefined>): string | undefined {
  const k = env[KEY_ENV];
  return k === undefined || k === "" ? undefined : k;
}

export const CUSTOM_ORIGIN_KEY_MESSAGE = `A custom API URL needs the key in ${KEY_ENV}: the stored key is only sent to ${DEFAULT_ORIGIN}.`;
