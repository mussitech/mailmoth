import { keyPrefix } from "./config.ts";
import { connectionCode, isRow, readCapped, str } from "./util.ts";

/** Message text is capped at 256 KB by the server; 1 MiB bounds anything a rogue origin could send. */
export const MAX_RESPONSE_BYTES = 1024 * 1024;

export interface ApiReply {
  status: number;
  headers: Headers;
  json: unknown;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}

/** A request that never got an answer: the connection failed. Never carries the URL, a header or the key. */
export class NetworkError extends Error {
  constructor(
    readonly host: string,
    readonly code: string,
  ) {
    super(`Could not reach ${host} (${code}).`);
  }
}

export interface ClientDeps {
  origin: string;
  /** Absent for the device-login calls, which carry no Authorization. */
  key?: string;
  fetch: typeof fetch;
  /** Pause between tries of a request that may be repeated; default a real timer. */
  sleep?: (ms: number) => Promise<void>;
}

export interface RequestOptions {
  /**
   * Extra tries after a connection failure (never after an answer, whatever its status). Only for requests that
   * are safe to repeat: reads, and calls that write nothing. A delete or any other write never sets it.
   */
  retries?: number;
}

export interface ApiClient {
  request(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    options?: RequestOptions,
  ): Promise<ApiReply>;
}

/** Retry-After in seconds (the API sends 1..60), clamped; a missing or junk value counts as 60. */
export function retryAfterSeconds(headers: Headers): number {
  const n = Number(headers.get("retry-after"));
  return Number.isFinite(n) && n >= 1 ? Math.min(Math.ceil(n), 60) : 60;
}

export function createClient(d: ClientDeps): ApiClient {
  return {
    async request(method, path, body, signal, options) {
      const headers: Record<string, string> = { accept: "application/json" };
      if (d.key !== undefined) headers.authorization = `Bearer ${d.key}`;
      if (body !== undefined) headers["content-type"] = "application/json";
      const url = new URL(path, d.origin);
      const pause = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
      let res: Response | undefined;
      for (let attempt = 0; res === undefined; attempt++) {
        try {
          res = await d.fetch(url, {
            method,
            headers,
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            // The key must never follow a redirect to another origin.
            redirect: "error",
            ...(signal === undefined ? {} : { signal }),
          });
        } catch (error) {
          if (signal?.aborted === true) throw error;
          if (attempt >= (options?.retries ?? 0)) {
            throw new NetworkError(url.hostname, connectionCode(error));
          }
          await pause(300 * (attempt + 1));
        }
      }
      const text = await readCapped(res.body, MAX_RESPONSE_BYTES);
      if (text === null) throw new ApiError(res.status, "The server answer is too large.");
      let json: unknown;
      if (text !== "") {
        try {
          json = JSON.parse(text);
        } catch {
          json = undefined;
        }
      }
      return { status: res.status, headers: res.headers, json };
    },
  };
}

/** A human message for a non-success reply; never contains the key beyond its prefix. */
export function failure(reply: ApiReply, key: string): ApiError {
  const code = isRow(reply.json) ? str(reply.json, "error") : undefined;
  switch (reply.status) {
    case 401:
      return new ApiError(401, `The API key ${keyPrefix(key)} is invalid or revoked.`);
    case 403:
      return new ApiError(403, "Forbidden: this key is read-only or out of scope.");
    case 404:
      return new ApiError(404, "Not found (unknown id, or not an address of this key).");
    case 429:
      return new ApiError(429, "Rate limited.", retryAfterSeconds(reply.headers));
    default:
      return new ApiError(reply.status, `Server error ${reply.status}${code ? ` (${code})` : ""}.`);
  }
}
