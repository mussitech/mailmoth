import { homedir } from "node:os";
import { setTimeout as sleepFor } from "node:timers/promises";
import { type ApiClient, ApiError, createClient, failure } from "./api.ts";
import { parseAddress } from "./cli.ts";
import {
  DEFAULT_ORIGIN,
  explicitEnvKey,
  MAIL_DOMAIN,
  mayUseStoredKey,
  resolveOrigin,
} from "./config.ts";
import {
  type ExpectFilter,
  type ExpectLink,
  type ExpectMatch,
  type ExpectOutcome,
  type ExpectProgress,
  type ExpectReason,
  type ExpectVerdict,
  expectMessage,
  type SeenMail,
  type TermRules,
} from "./expect.ts";
import { createStore, realUserHome, runProgram } from "./secret-store.ts";
import {
  int,
  isMessageId,
  isRow,
  type LinkVerdict,
  type Row,
  str,
  strings,
  verdictOf,
} from "./util.ts";
import { getWithRetry, waitForMessage } from "./wait.ts";

export interface MailmothOptions {
  /**
   * Default: MAILMOTH_API_KEY, then the key stored by `mailmoth login` or `mailmoth set-secret`. With a custom
   * `baseUrl` only this option or MAILMOTH_API_KEY counts: a stored key is only sent to https://mailmoth.dev.
   */
  apiKey?: string;
  /** Default: https://mailmoth.dev (http only for localhost). */
  baseUrl?: string;
  /** A custom fetch (proxy, tests). Default: the global fetch. */
  fetch?: typeof fetch;
}

export interface CallOptions {
  /** Aborts the call: it rejects with a MailmothError of code "aborted". */
  signal?: AbortSignal;
}

/** Internal time source; tests inject one through `withClock`, it is not part of the public surface. */
export interface Clock {
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const realClock: Clock = {
  now: Date.now,
  sleep: (ms, signal) => sleepFor(ms, undefined, signal === undefined ? {} : { signal }),
};
const clocks = new WeakMap<MailmothOptions, Clock>();

/** Test-only: the options object, bound to a fake clock. Not exported from the package index. */
export function withClock(opts: MailmothOptions, clock: Clock): MailmothOptions {
  clocks.set(opts, clock);
  return opts;
}

/** An action link with the server's verdict. Open a link only when `verdict` is "clean". */
export interface LinkCheck {
  url: string;
  verdict: LinkVerdict;
  /** Cautions the server found in the URL itself: `http`, `userinfo`. */
  notes: string[];
}

export interface Message {
  id: string;
  to: string;
  from: string;
  subject: string;
  /** ISO 8601. */
  receivedAt: string;
  /** Plain text, capped by the server at 256 KB. Only on `getMessage` and `waitForMessage`. */
  text?: string;
  /** First verification code the server extracted. */
  otp?: string;
  /** Action links (verify, reset, magic). Empty in `listMessages`: use `getMessage` for them. */
  links: string[];
  /** The same action links with the server-computed verdict. Empty in `listMessages`. */
  linkChecks: LinkCheck[];
  /** Pass as `after` to `waitForMessage` to wait for mail newer than this one. */
  cursor: string;
}

export interface ExpectOptions extends CallOptions {
  /** Ceiling for the whole call, default 30 000. `0` = a check of the mail already there. */
  timeoutMs?: number;
  /** A `cursor` from an earlier result. Without it only mail that arrives from this call on counts. */
  after?: string;
  /** expect_none: `ok` when nothing matches by the deadline. */
  none?: boolean;
  /**
   * Set `"unverified"` when an earlier result of the same chain had `priorNeeded: true` (a mail was not examined):
   * a timeout or an expect_none pass is then `unverified`, never `fail`/`pass`. A match always stays a pass.
   */
  prior?: "unverified";
  /**
   * Regexes applied HERE, on your own CPU, never sent to the server. Subject input is capped at 1000
   * characters and body text at 64 KB, but a catastrophic pattern of yours can still hang your process.
   * `g`/`y` flags are ignored. Mail that misses is skipped by cursor, never lost.
   */
  subjectRegex?: RegExp;
  bodyRegex?: RegExp;
}

interface ExpectBase {
  /** Check this one: `pass` (the expectation held), `fail` (verified it did not) or `unverified` (a mail was not examined). */
  verdict: ExpectVerdict;
  /** The mail that matched (the offending one when `reason` is `matched`). `links` is empty: use `getMessage`. */
  message?: Message;
  otp?: string;
  link?: ExpectLink;
  /** Pass as `after` next time. Undefined only when no server call completed. */
  cursor?: string;
  /** True when the next call of the chain must pass `prior: "unverified"` (a mail was not examined, here or earlier). */
  priorNeeded: boolean;
  /** What the last server answer saw (at most 5). */
  seen: SeenMail[];
  /** Mails stepped past because they could not be read: NOT examined. */
  skipped: SeenMail[];
}

/**
 * The result. Read `verdict`, not `reason === "timeout"` (a timeout after a skipped mail is `unverified`). A miss is a result: `ok: false` with `reason` `timeout`, `no_match`, `matched` (none mode),
 * `limit` or `unreadable` (a mail could not be examined: never read it as "nothing matched").
 */
export type ExpectResult =
  ({ ok: true } & ExpectBase) | ({ ok: false; reason: ExpectReason } & ExpectBase);

export interface Inbox {
  readonly address: string;
  /**
   * Waits for a mail matching the structured `filter` (terms are matched by the server, no regex there) and
   * the optional local regexes. Resolves with the verdict, including a miss (`ok: false`); rejects only on
   * invalid arguments, auth or server errors.
   */
  expect(filter?: ExpectFilter, opts?: ExpectOptions): Promise<ExpectResult>;
}

export type {
  ExpectFilter,
  ExpectLink,
  ExpectMatch,
  ExpectReason,
  ExpectVerdict,
  SeenMail,
  TermRules,
};

export class MailmothError extends Error {
  readonly status?: number;
  readonly code?: string;
  /** On a failed `expect`: the last fully judged cursor (pass it as `after` to resume). */
  cursor?: string;
  /** On a failed `expect`: mail that was skipped and never examined. */
  skipped?: SeenMail[];
  /** On a failed `expect`: resume with `prior: "unverified"` (a mail was not examined, here or earlier). */
  priorNeeded?: boolean;
  constructor(message: string, opts: { status?: number; code?: string; cause?: unknown } = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "MailmothError";
    if (opts.status !== undefined) this.status = opts.status;
    if (opts.code !== undefined) this.code = opts.code;
  }
}

const MAX_RATE_LIMIT_RETRIES = 2;
const NO_KEY =
  "No API key: pass apiKey, set MAILMOTH_API_KEY (CI), or run `mailmoth login` on this machine.";
const DEFAULT_TIMEOUT_MS = 60_000;

function codeFor(status: number): string {
  switch (status) {
    case 0:
      return "network";
    case 400:
      return "invalid_argument";
    case 401:
      return "unauthorized";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 429:
      return "rate_limited";
    default:
      return "server_error";
  }
}

function invalid(message: string): MailmothError {
  return new MailmothError(message, { code: "invalid_argument" });
}

function timedOut(to: string, ms: number): MailmothError {
  return new MailmothError(`No message to ${to} within ${ms} ms.`, { code: "timeout" });
}

function badResponse(): MailmothError {
  return new MailmothError("Unexpected server answer.", { code: "bad_response" });
}

function idOf(row: Row): string {
  const id = str(row, "id");
  if (id === undefined) throw badResponse();
  return id;
}

function rowOf(json: unknown): Row {
  if (!isRow(json)) throw badResponse();
  return json;
}

function fromApi(err: ApiError): MailmothError {
  return new MailmothError(err.message, { status: err.status, code: codeFor(err.status) });
}

/** parseAddress throws the CLI's usage error; the library reports it as an invalid argument. */
function parse(address: string): { slug: string; tag: string | undefined } {
  try {
    return parseAddress(address);
  } catch (err) {
    throw invalid(err instanceof Error ? err.message : "Invalid address.");
  }
}

function addressOf(row: Row): string {
  const tag = str(row, "tag");
  return `${str(row, "slug") ?? ""}${tag ? `+${tag}` : ""}@${MAIL_DOMAIN}`;
}

function base(row: Row): Omit<Message, "links" | "linkChecks"> | undefined {
  const id = str(row, "id");
  const seq = int(row, "seq");
  if (id === undefined || seq === undefined) return undefined;
  return {
    id,
    to: addressOf(row),
    from: str(row, "from") ?? "",
    subject: str(row, "subject") ?? "",
    receivedAt: new Date(int(row, "receivedAt") ?? 0).toISOString(),
    cursor: String(seq),
  };
}

/** A list/wait item: metadata and the OTPs; the server sends only a count of links here. */
function fromItem(row: Row): Message {
  const b = base(row);
  if (b === undefined)
    throw new MailmothError("Unexpected server answer.", { code: "bad_response" });
  const otp = strings(isRow(row.summary) ? row.summary.otps : undefined)[0];
  return { ...b, links: [], linkChecks: [], ...(otp === undefined ? {} : { otp }) };
}

/** A message detail: adds the text and the action links. */
function fromDetail(row: Row): Message {
  const b = base(row);
  if (b === undefined)
    throw new MailmothError("Unexpected server answer.", { code: "bad_response" });
  const extracted = isRow(row.extracted) ? row.extracted : {};
  const otp = strings(extracted.otps)[0];
  const text = str(row, "text");
  const linkChecks = Array.isArray(extracted.links)
    ? extracted.links.flatMap((l) =>
        isRow(l) && typeof l.url === "string"
          ? [{ url: l.url, verdict: verdictOf(l.verdict), notes: strings(l.notes) }]
          : [],
      )
    : [];
  return {
    ...b,
    links: linkChecks.map((l) => l.url),
    linkChecks,
    ...(text === undefined ? {} : { text }),
    ...(otp === undefined ? {} : { otp }),
  };
}

function resultOf(out: ExpectOutcome): ExpectResult {
  const base: ExpectBase = {
    verdict: out.verdict,
    priorNeeded: out.priorNeeded,
    ...(out.message === undefined ? {} : { message: fromItem(out.message) }),
    ...(out.otp === undefined ? {} : { otp: out.otp }),
    ...(out.link === undefined ? {} : { link: out.link }),
    ...(out.cursor === undefined ? {} : { cursor: out.cursor }),
    seen: out.seen,
    skipped: out.skipped,
  };
  return out.ok ? { ok: true, ...base } : { ok: false, reason: out.reason, ...base };
}

export class Mailmoth {
  readonly #opts: MailmothOptions;
  readonly #clock: Clock;
  #ready: Promise<{ client: ApiClient; key: string }> | undefined;

  constructor(opts: MailmothOptions = {}) {
    this.#opts = opts;
    this.#clock = clocks.get(opts) ?? realClock;
  }

  /** `slug@mailmoth.dev` or `slug+tag@mailmoth.dev`, validated and lowercased like the CLI. */
  address(slug: string, tag?: string): string {
    if (slug === "") throw invalid("The slug cannot be empty.");
    if (tag === "") throw invalid("The tag cannot be empty (omit it for no tag).");
    const full = `${slug}${tag === undefined ? "" : `+${tag}`}@${MAIL_DOMAIN}`;
    const parsed = parse(full);
    if (parsed.slug !== slug.toLowerCase() || parsed.tag !== tag?.toLowerCase()) {
      throw invalid("A slug or tag cannot contain + or @.");
    }
    return `${parsed.slug}${parsed.tag === undefined ? "" : `+${parsed.tag}`}@${MAIL_DOMAIN}`;
  }

  /**
   * Resolves with the oldest message to `to` that arrived after `after` (a `cursor`). Without `after`
   * it sees only mail that arrives from this call on; pass "0" to include mail already there.
   * `timeoutMs` is a ceiling for the whole call, including fetching the message: past it the call
   * rejects with MailmothError code "timeout".
   */
  async waitForMessage(
    o: { to: string; timeoutMs?: number; after?: string } & CallOptions,
  ): Promise<Message> {
    const { slug, tag } = parse(o.to);
    if (o.after !== undefined && !/^\d+$/.test(o.after)) {
      throw invalid("after must be a cursor taken from a Message.");
    }
    const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1) throw invalid("timeoutMs must be positive.");
    const { client, key } = await this.#api();
    const deadline = this.#clock.now() + timeoutMs;
    const timer = AbortSignal.timeout(timeoutMs);
    const signal = o.signal === undefined ? timer : AbortSignal.any([o.signal, timer]);
    try {
      const out = await waitForMessage(
        {
          client,
          now: this.#clock.now,
          sleep: (ms) => this.#clock.sleep(ms, signal),
          signal,
        },
        { slug, tag, after: o.after, timeoutMs, otp: false, key },
      );
      if (out.kind === "timeout") throw timedOut(o.to, timeoutMs);
      return fromDetail(
        rowOf(await this.#get(`/api/messages/${idOf(out.message)}`, signal, deadline)),
      );
    } catch (err) {
      throw this.#map(err, o.signal, timer, timedOut(o.to, timeoutMs));
    }
  }

  /** A handle on one address (`slug@` = every tag, `slug+tag@` = that tag) with `expect`. */
  inbox(to: string): Inbox {
    const { slug, tag } = parse(to);
    return {
      address: this.address(slug, tag),
      expect: (filter, opts) => this.#expect(to, filter, opts),
    };
  }

  async #expect(
    to: string,
    filter: ExpectFilter | undefined,
    o: ExpectOptions = {},
  ): Promise<ExpectResult> {
    const { slug, tag } = parse(to);
    if (o.after !== undefined && !/^\d+$/.test(o.after)) {
      throw invalid("after must be a cursor taken from a result or a Message.");
    }
    const timeoutMs = o.timeoutMs ?? 30_000;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw invalid("timeoutMs must be 0 or more.");
    const { client, key } = await this.#api();
    const timer = AbortSignal.timeout(timeoutMs + 15_000); // the call's own grace on top of the deadline
    const signal = o.signal === undefined ? timer : AbortSignal.any([o.signal, timer]);
    const progress: ExpectProgress = { skipped: [] };
    try {
      const out = await expectMessage(
        { client, now: this.#clock.now, sleep: (ms) => this.#clock.sleep(ms, signal), signal },
        {
          slug,
          tag,
          filter,
          after: o.after,
          timeoutMs,
          none: o.none === true,
          prior: o.prior === "unverified",
          ...(o.subjectRegex === undefined ? {} : { subject: o.subjectRegex }),
          ...(o.bodyRegex === undefined ? {} : { body: o.bodyRegex }),
          key,
          progress,
        },
      );
      return resultOf(out);
    } catch (err) {
      const mapped = this.#map(err, o.signal, timer, timedOut(to, timeoutMs));
      // Resume point: where the last fully judged mail ended, and what was skipped unexamined.
      if (progress.cursor !== undefined) mapped.cursor = progress.cursor;
      mapped.skipped = progress.skipped;
      mapped.priorNeeded = o.prior === "unverified" || progress.skipped.length > 0;
      throw mapped;
    }
  }

  /** Newest first. Each item has no `text` and empty `links`; use `getMessage` for those. */
  async listMessages(
    o: { slug?: string; to?: string; limit?: number } & CallOptions = {},
  ): Promise<Message[]> {
    const limit = o.limit ?? 25;
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw invalid("limit must be a whole number from 1 to 50.");
    }
    const q = new URLSearchParams({ limit: String(limit) });
    const target = o.to === undefined ? undefined : parse(o.to);
    if (target !== undefined && o.slug !== undefined && o.slug.toLowerCase() !== target.slug) {
      throw invalid("slug and to point at different inboxes.");
    }
    const slug = target?.slug ?? o.slug?.toLowerCase();
    if (slug !== undefined) q.set("slug", slug);
    if (target?.tag !== undefined) q.set("tag", target.tag);
    try {
      const json = await this.#get(`/api/messages?${q.toString()}`, o.signal);
      if (!isRow(json) || !Array.isArray(json.items)) throw badResponse();
      return json.items.filter(isRow).map(fromItem);
    } catch (err) {
      throw this.#map(err, o.signal);
    }
  }

  async getMessage(id: string, o: CallOptions = {}): Promise<Message> {
    if (!isMessageId(id)) throw invalid("Not a message id.");
    try {
      return fromDetail(rowOf(await this.#get(`/api/messages/${id}`, o.signal)));
    } catch (err) {
      throw this.#map(err, o.signal);
    }
  }

  /** Every failure leaves as a MailmothError: API errors, aborts, and (with `timer`) the deadline. */
  #map(
    err: unknown,
    user: AbortSignal | undefined,
    timer?: AbortSignal,
    onTimer?: MailmothError,
  ): MailmothError {
    if (err instanceof MailmothError) return err;
    if (err instanceof ApiError) return fromApi(err);
    if (user?.aborted === true) {
      return new MailmothError("The call was aborted.", { code: "aborted", cause: err });
    }
    if (timer?.aborted === true && onTimer !== undefined) return onTimer;
    return new MailmothError("Unexpected error.", { code: "network", cause: err });
  }

  #api(): Promise<{ client: ApiClient; key: string }> {
    // A failed resolution is not cached: the next call tries again (the key may have been stored since).
    this.#ready ??= this.#connect().catch((err: unknown) => {
      this.#ready = undefined;
      throw err;
    });
    return this.#ready;
  }

  async #connect(): Promise<{ client: ApiClient; key: string }> {
    let origin: string;
    try {
      origin = resolveOrigin({ MAILMOTH_URL: this.#opts.baseUrl });
    } catch (err) {
      throw invalid(
        err instanceof Error ? err.message.replace("MAILMOTH_URL", "baseUrl") : "Bad baseUrl.",
      );
    }
    let key = this.#opts.apiKey;
    if (key === undefined && !mayUseStoredKey(origin)) {
      key = explicitEnvKey(process.env);
      if (key === undefined) {
        throw new MailmothError(
          `A custom baseUrl needs an explicit apiKey or MAILMOTH_API_KEY: the stored key is only sent to ${DEFAULT_ORIGIN}.`,
          { code: "explicit_key_required" },
        );
      }
    }
    if (key === undefined) {
      try {
        key = await createStore({
          env: process.env,
          home: homedir(),
          platform: process.platform,
          run: runProgram,
          userHome: realUserHome(),
        }).get();
      } catch (err) {
        throw new MailmothError("Could not read the stored API key.", {
          code: "no_api_key",
          cause: err,
        });
      }
    }
    if (key === undefined || key === "") throw new MailmothError(NO_KEY, { code: "no_api_key" });
    return { key, client: createClient({ origin, key, fetch: this.#opts.fetch ?? fetch }) };
  }

  /** GET through the shared retry policy (5xx/network backoff, 429 Retry-After), bounded by `deadline`. */
  async #get(path: string, signal?: AbortSignal, deadline?: number): Promise<unknown> {
    const { client, key } = await this.#api();
    const reply = await getWithRetry(
      {
        client,
        now: this.#clock.now,
        sleep: (ms) => this.#clock.sleep(ms, signal),
        ...(signal === undefined ? {} : { signal }),
      },
      path,
      {
        key,
        maxRateLimited: MAX_RATE_LIMIT_RETRIES,
        ...(deadline === undefined ? {} : { deadline }),
      },
    );
    if (reply === "deadline") throw new MailmothError("Out of time.", { code: "timeout" });
    if (reply.status !== 200) throw fromApi(failure(reply, key));
    return reply.json;
  }
}
