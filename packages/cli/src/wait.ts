import { type ApiClient, ApiError, type ApiReply, failure, retryAfterSeconds } from "./api.ts";
import { int, isRow, type Row, strings } from "./util.ts";

export interface WaitOptions {
  slug: string;
  tag: string | undefined;
  /** A `seq` cursor. undefined = only mail that becomes visible from the first call on. */
  after: string | undefined;
  timeoutMs: number;
  /** Return only a message that carries a code; others are skipped (cursor moves past them). */
  otp: boolean;
  key: string;
}

export interface WaitDeps {
  client: ApiClient;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Aborts the request in flight; an abort is never retried. */
  signal?: AbortSignal;
}

export type WaitOutcome =
  | { kind: "message"; message: Row; cursor: string; otp: string | undefined }
  | { kind: "timeout"; cursor: string | undefined };

const MAX_SERVER_WAIT = 60;
const MAX_TRANSIENT_FAILURES = 3;

export interface RetryOptions {
  key: string;
  /** Absolute time (d.now() scale) after which nothing more is slept or retried. */
  deadline?: number;
  /** How many 429 answers are slept through before the 429 is returned as is. */
  maxRateLimited: number;
}

/**
 * GET with the retry policy of the API contract, shared by wait, list and get: a network error or 5xx
 * is retried with backoff (1s, 2s, 4s) and then fails as "not reachable"; a 429 sleeps the server's
 * Retry-After. Sleeps never pass `deadline`: "deadline" is returned instead. An abort is rethrown.
 */
export async function getWithRetry(
  d: WaitDeps,
  path: string,
  o: RetryOptions,
): Promise<ApiReply | "deadline"> {
  let transient = 0;
  let limited = 0;
  const room = (ms: number) => o.deadline === undefined || ms < o.deadline - d.now();
  for (;;) {
    let reply: ApiReply | undefined;
    try {
      reply = await d.client.request("GET", path, undefined, d.signal);
    } catch (err) {
      if (err instanceof ApiError || d.signal?.aborted === true) throw err;
      reply = undefined; // network error: retried below
    }
    if (reply === undefined || reply.status >= 500) {
      if (++transient > MAX_TRANSIENT_FAILURES) {
        throw new ApiError(reply?.status ?? 0, "The server is not reachable.");
      }
      const ms = 1000 * 2 ** (transient - 1);
      if (!room(ms)) return "deadline";
      await d.sleep(ms);
      continue;
    }
    if (reply.status !== 429 || limited >= o.maxRateLimited) return reply;
    limited++;
    const ms = (failure(reply, o.key).retryAfter ?? retryAfterSeconds(reply.headers)) * 1000;
    if (!room(ms)) return "deadline";
    await d.sleep(ms);
  }
}

/**
 * The cursor loop of the API contract: never a time, only `seq`. First call has no `after` (the server
 * reads the account cursor at call start, so nothing that becomes visible later is missed); a 200 moves
 * `after` to the message's `seq`, a 204 to `x-mailmoth-cursor`. Mail is returned oldest first, so a
 * skipped message (no code) never hides a later one. `timeoutMs` is a ceiling: the last server wait is
 * rounded up to whole seconds, so callers that need a hard stop also pass a `signal`.
 */
export async function waitForMessage(d: WaitDeps, o: WaitOptions): Promise<WaitOutcome> {
  const deadline = d.now() + o.timeoutMs;
  let after = o.after;
  for (;;) {
    const left = Math.ceil((deadline - d.now()) / 1000);
    if (left <= 0) return { kind: "timeout", cursor: after };
    const q = new URLSearchParams({ slug: o.slug });
    if (o.tag !== undefined) q.set("tag", o.tag);
    if (after !== undefined) q.set("after", after);
    q.set("timeout", String(Math.min(left, MAX_SERVER_WAIT)));

    const reply = await getWithRetry(d, `/api/messages/wait?${q.toString()}`, {
      key: o.key,
      deadline,
      maxRateLimited: Number.POSITIVE_INFINITY,
    });
    if (reply === "deadline") return { kind: "timeout", cursor: after };
    if (reply.status === 204) {
      const cursor = reply.headers.get("x-mailmoth-cursor");
      if (cursor === null || !/^\d+$/.test(cursor)) {
        throw new ApiError(204, "The server sent no cursor; stopping rather than risk a gap.");
      }
      after = cursor;
      continue;
    }
    if (reply.status !== 200 || !isRow(reply.json) || !isRow(reply.json.message)) {
      throw reply.status === 200
        ? new ApiError(200, "Unexpected server answer.")
        : failure(reply, o.key);
    }
    const message = reply.json.message;
    const seq = int(message, "seq");
    if (seq === undefined) throw new ApiError(200, "The message has no seq cursor.");
    after = String(seq);
    const summary = isRow(message.summary) ? message.summary : {};
    const otp = strings(summary.otps)[0];
    if (!o.otp || otp !== undefined) return { kind: "message", message, cursor: after, otp };
  }
}
