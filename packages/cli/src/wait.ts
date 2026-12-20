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

/** After the deadline a call still gets this long to examine mail already visible (and to retry a transient failure). */
export const GRACE_MS = 5000;
const MAX_SERVER_WAIT = 60;
const MAX_TRANSIENT_FAILURES = 3;

export interface RetryOptions {
  key: string;
  /** JSON body: the request is then a POST (used by expect), otherwise a GET. */
  body?: unknown;
  /**
   * Before a retry (429 or 5xx with a reply) builds the next body from that reply, so a cursor the server
   * sent is never dropped. Without it the same body is resent.
   */
  rebody?: (reply: ApiReply) => unknown;
  /** Absolute time (d.now() scale) after which nothing more is slept or retried. */
  deadline?: number;
  /** How many 429 answers are slept through before the 429 is returned as is. */
  maxRateLimited: number;
}

/**
 * GET (or POST, when `body` is given) with the retry policy of the API contract, shared by wait, list, get and expect: a network error or 5xx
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
  let body = o.body;
  const room = (ms: number) => o.deadline === undefined || ms < o.deadline - d.now();
  for (;;) {
    let reply: ApiReply | undefined;
    try {
      reply = await d.client.request(body === undefined ? "GET" : "POST", path, body, d.signal);
    } catch (err) {
      if (err instanceof ApiError || d.signal?.aborted === true) throw err;
      reply = undefined; // network error: retried below
    }
    if (
      reply !== undefined &&
      o.rebody !== undefined &&
      (reply.status >= 500 || reply.status === 429)
    ) {
      body = o.rebody(reply);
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
 * The account's cursor right now, so no request ever goes out without `after` (a retry after a dropped connection
 * would otherwise start from a later "now" and lose a mail the first attempt had found). `timeout=0` answers
 * from the account row without waiting; a mail that slipped in between is not lost: its `seq - 1` is the cursor.
 */
export async function accountCursor(
  d: WaitDeps,
  slug: string,
  tag: string | undefined,
  key: string,
  deadline: number,
): Promise<string | "deadline"> {
  const q = new URLSearchParams({ slug, timeout: "0" });
  if (tag !== undefined) q.set("tag", tag);
  const reply = await getWithRetry(d, `/api/messages/wait?${q.toString()}`, {
    key,
    deadline,
    maxRateLimited: Number.POSITIVE_INFINITY,
  });
  if (reply === "deadline") return "deadline";
  if (reply.status === 204) {
    const cursor = reply.headers.get("x-mailmoth-cursor");
    if (cursor !== null && /^\d+$/.test(cursor)) return cursor;
    throw new ApiError(204, "The server sent no cursor; stopping rather than risk a gap.");
  }
  const seq =
    reply.status === 200 && isRow(reply.json) && isRow(reply.json.message)
      ? int(reply.json.message, "seq")
      : undefined;
  if (seq === undefined)
    throw reply.status === 200
      ? new ApiError(200, "Unexpected server answer.")
      : failure(reply, key);
  return String(Math.max(0, seq - 1));
}

/**
 * The cursor loop of the API contract: never a time, only `seq`. Without `after` the account cursor is read first
 * (`accountCursor`), so every request carries one and nothing that becomes visible later is missed; a 200 moves
 * `after` to the message's `seq`, a 204 to `x-mailmoth-cursor`. Mail is returned oldest first, so a
 * skipped message (no code) never hides a later one. `timeoutMs` is a ceiling: the last server wait is
 * rounded up to whole seconds, so callers that need a hard stop also pass a `signal`.
 */
export async function waitForMessage(d: WaitDeps, o: WaitOptions): Promise<WaitOutcome> {
  const deadline = d.now() + o.timeoutMs;
  let after = o.after;
  if (after === undefined) {
    const first = await accountCursor(d, o.slug, o.tag, o.key, deadline + GRACE_MS);
    if (first === "deadline") return { kind: "timeout", cursor: undefined };
    after = first;
  }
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
