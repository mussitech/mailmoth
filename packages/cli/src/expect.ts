import { ApiError, type ApiReply, failure } from "./api.ts";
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
import { accountCursor, GRACE_MS, getWithRetry, type WaitDeps } from "./wait.ts";

/** Rules on a list of terms; matching is a normalized "contains" done by the server. */
export interface TermRules {
  all?: string[];
  any?: string[];
  none?: string[];
}

/** The server's structured filter (`POST /api/messages/expect`). Fields AND together. */
export interface ExpectMatch {
  from?: { is?: string; domain?: string; contains?: string };
  subject?: TermRules & { starts_with?: string };
  otp?: { present?: boolean; length?: number; digits_only?: boolean };
  link?: { kind?: "verify" | "reset" | "magic"; host?: string; verdict?: LinkVerdict };
  token?: { present: boolean };
  body?: TermRules;
}

export interface ExpectFilter {
  match?: ExpectMatch;
  /** OR between blocks (at most 3), together with `match`. */
  any_of?: { match: ExpectMatch }[];
}

/** A mail the call looked at without a verdict, or stepped past. */
export interface SeenMail {
  id: string;
  seq: string;
  from: string;
  subject: string;
  failed: string;
  inconclusive: boolean;
  permanent: boolean;
}

export interface ExpectLink {
  url: string;
  kind?: string;
  verdict: LinkVerdict;
  notes: string[];
}

export type ExpectReason = "timeout" | "no_match" | "matched" | "limit" | "unreadable";

/**
 * The single answer to "did the expectation hold?", the same in both modes: `pass` (it held: a mail matched, or
 * with `none` nothing matched, verified), `fail` (it did not, verified: the timeout passed with every mail
 * examined, or with `none` a forbidden mail matched) or `unverified` (some mail was not examined: never read it as
 * either). Check this, not `reason === "timeout"`: a timeout after a skipped mail is `unverified`. (The CLI's
 * `--json` adds `error` when the call itself failed.)
 */
export type ExpectVerdict = "pass" | "fail" | "unverified";

type Raw = ({ ok: true } & ExpectDetail) | ({ ok: false; reason: ExpectReason } & ExpectDetail);
export type ExpectOutcome = Raw & { verdict: ExpectVerdict };

/** Filled as the call goes, so a failure (which throws) still knows the last cursor and what was skipped. */
export interface ExpectProgress {
  cursor?: string;
  skipped: SeenMail[];
}

export interface ExpectDetail {
  /** The list item of the mail that matched (or, for a `matched` failure, the offending one). */
  message?: Row;
  otp?: string;
  link?: ExpectLink;
  /** Pass it as `after` next time so no mail falls between calls. Undefined only when no call completed. */
  cursor: string | undefined;
  /** What the last server answer saw (at most 5, as the server contract says). */
  seen: SeenMail[];
  /** Mails stepped past after 3 failed reads: they were NOT examined. */
  skipped: SeenMail[];
}

export interface ExpectRequest {
  slug: string;
  tag: string | undefined;
  filter: ExpectFilter | undefined;
  /** A `seq` cursor. undefined = only mail that becomes visible from the first call on. */
  after: string | undefined;
  timeoutMs: number;
  /** expect_none: passes when nothing matches by the deadline. */
  none: boolean;
  /**
   * Local regexes (the user's own CPU, never sent): `subject` runs on the subject, `body` on the message
   * text. Both must hit. They narrow the server's hit, they never widen it.
   */
  subject?: RegExp;
  body?: RegExp;
  key: string;
  /** Optional: updated live with the last cursor and the skipped mail, for the caller's error path. */
  progress?: ExpectProgress;
}

const MAX_SERVER_SECONDS = 60;
const UNREADABLE_ATTEMPTS = 3;
const UNREADABLE_PAUSE_MS = 5000;
/**
 * Regex input caps. A regex runs on this thread and cannot be interrupted, so a catastrophic pattern (nested
 * quantifiers) of the user's own can still hang their own process: the caps only bound the damage.
 */
export const REGEX_SUBJECT_CHARS = 1000;
export const REGEX_BODY_CHARS = 64 * 1024;
/**
 * The API cuts the HTML it converts to text at 256 KB and does not say whether it did. A message bigger than this
 * may have had its text cut that way, so a body regex that misses on it is unknown, not a miss.
 * shortcut: needs a `textTruncated` field on GET /api/messages/:id to be exact.
 */
const BODY_SIZE_DOUBT = 256 * 1024;

/** The regex without `g`/`y`, so `test` carries no state between mails. */
export function stateless(re: RegExp): RegExp {
  return new RegExp(re.source, re.flags.replace(/[gy]/g, ""));
}

function seenOf(v: unknown): SeenMail[] {
  if (!Array.isArray(v)) return [];
  return v.filter(isRow).flatMap((e) => {
    const seq = int(e, "seq");
    if (seq === undefined) return [];
    return [
      {
        id: str(e, "id") ?? "",
        seq: String(seq),
        from: str(e, "from") ?? "",
        subject: str(e, "subject") ?? "",
        failed: str(e, "failed") ?? "",
        inconclusive: e.inconclusive === true,
        permanent: e.permanent === true,
      },
    ];
  });
}

function linkOf(v: unknown): ExpectLink | undefined {
  if (!isRow(v)) return undefined;
  const url = str(v, "url");
  if (url === undefined) return undefined;
  const kind = str(v, "kind");
  return {
    url,
    ...(kind === undefined ? {} : { kind }),
    verdict: verdictOf(v.verdict),
    notes: strings(v.notes),
  };
}

const bad = () => new ApiError(200, "Unexpected server answer.");

/** A cursor the server sent with a reply (body, else `x-mailmoth-cursor` as on 429/503), digits only. */
function cursorOf(reply: ApiReply): string | undefined {
  const fromBody = isRow(reply.json) ? str(reply.json, "cursor") : undefined;
  const c = fromBody ?? reply.headers.get("x-mailmoth-cursor") ?? undefined;
  return c !== undefined && /^\d+$/.test(c) ? c : undefined;
}

/** Local evaluation is three-valued like the server's: a miss is only a CERTAIN miss. */
type Local = { v: "match" } | { v: "miss" } | { v: "unknown"; transient: boolean; why: string };
const MATCH: Local = { v: "match" };
const MISS: Local = { v: "miss" };

function unreadableMail(message: Row, why: string): SeenMail {
  const seq = int(message, "seq");
  return {
    id: str(message, "id") ?? "",
    seq: String(seq ?? ""),
    from: str(message, "from") ?? "",
    subject: str(message, "subject") ?? "",
    failed: why,
    inconclusive: true,
    permanent: true,
  };
}

/**
 * The expect loop. The server examines the structured filter; this adds local regexes. A local miss moves the
 * cursor past that mail and asks again until the deadline, so no mail is lost or examined twice. Local rules are
 * three-valued: a regex that could not be evaluated (no text, text cut at the cap, read failed) is UNKNOWN, never
 * a miss. Unknown and transient is retried; after 3 attempts `expect` steps past it (reported in `skipped`),
 * `expect_none` never does (a pass would claim a mail was examined that was not). Unknown and permanent: `expect`
 * steps past at once, `expect_none` stops with `unreadable`.
 */
export async function expectMessage(d: WaitDeps, o: ExpectRequest): Promise<ExpectOutcome> {
  const raw = await expectLoop(d, o);
  let verdict: ExpectVerdict;
  if (raw.ok) verdict = o.none && raw.skipped.length > 0 ? "unverified" : "pass";
  else if (raw.reason === "matched") verdict = "fail";
  else verdict = raw.reason === "timeout" && raw.skipped.length === 0 ? "fail" : "unverified";
  return { ...raw, verdict };
}

async function expectLoop(d: WaitDeps, o: ExpectRequest): Promise<Raw> {
  const deadline = d.now() + o.timeoutMs;
  const hard = deadline + GRACE_MS;
  const subject = o.subject === undefined ? undefined : stateless(o.subject);
  const body = o.body === undefined ? undefined : stateless(o.body);
  const skipped: SeenMail[] = [];
  const start = o.after ?? (await accountCursor(d, o.slug, o.tag, o.key, hard));
  if (start === "deadline")
    return { ok: false, reason: "unreadable", cursor: undefined, seen: [], skipped };
  let after: string = start;
  let lastSeen: SeenMail[] = [];
  const skip = (mail: SeenMail) => {
    if (!skipped.some((e) => e.seq === mail.seq)) skipped.push(mail);
  };
  /** Takes the skips of a server answer: every permanent `seen` entry and the server's `skipped` list (NOT examined). */
  const absorb = (json: Row): SeenMail[] => {
    const seen = seenOf(json.seen);
    for (const e of seen) if (e.permanent) skip(e);
    // The server's own list of every permanent skip of the call (not only the last 5 in `seen`).
    if (Array.isArray(json.skipped)) {
      for (const e of json.skipped) {
        const seq = isRow(e) ? int(e, "seq") : undefined;
        if (!isRow(e) || seq === undefined) continue;
        skip({
          id: str(e, "id") ?? "",
          seq: String(seq),
          from: "",
          subject: "",
          failed: "skipped by the server, not examined",
          inconclusive: true,
          permanent: true,
        });
      }
    }
    return seen;
  };
  let stuck: { seq: string; attempts: number } | undefined;

  /** The mail's text as the API serves it (the text part, else the HTML as text); null = nothing to read. */
  const evalBody = async (re: RegExp, message: Row): Promise<Local> => {
    const id = str(message, "id");
    if (id === undefined || !isMessageId(id)) throw bad();
    let reply: ApiReply | "deadline";
    try {
      reply = await getWithRetry(d, `/api/messages/${id}`, {
        key: o.key,
        deadline: hard,
        maxRateLimited: 2,
      });
    } catch (err) {
      if (err instanceof ApiError && (err.status === 0 || err.status >= 500)) {
        return { v: "unknown", transient: true, why: "body-re: the message could not be read" };
      }
      throw err;
    }
    if (reply === "deadline") {
      return { v: "unknown", transient: true, why: "body-re: out of time reading the message" };
    }
    if (reply.status === 404) {
      return { v: "unknown", transient: false, why: "body-re: the message is gone" };
    }
    if (reply.status === 429) {
      return { v: "unknown", transient: true, why: "body-re: rate limited reading the message" };
    }
    if (reply.status !== 200 || !isRow(reply.json)) throw failure(reply, o.key);
    const text = str(reply.json, "text");
    if (text === undefined || text.trim() === "") {
      return { v: "unknown", transient: false, why: "body-re: the message has no text" };
    }
    if (re.test(text.slice(0, REGEX_BODY_CHARS))) return MATCH;
    if (text.length > REGEX_BODY_CHARS) {
      return {
        v: "unknown",
        transient: false,
        why: "body-re: the text is longer than the regex input cap",
      };
    }
    const size = int(reply.json, "size");
    return size === undefined || size > BODY_SIZE_DOUBT
      ? {
          v: "unknown",
          transient: false,
          why: "body-re: a large message may have had its text cut",
        }
      : MISS;
  };

  /** Does the local rule accept this mail? No local rule: match. A certain miss wins over unknown. */
  const evalLocal = async (message: Row | undefined): Promise<Local> => {
    if (subject === undefined && body === undefined) return MATCH;
    if (message === undefined) throw bad();
    let result: Local = MATCH;
    if (subject !== undefined) {
      const s = str(message, "subject") ?? "";
      if (!subject.test(s.slice(0, REGEX_SUBJECT_CHARS))) {
        if (s.length <= REGEX_SUBJECT_CHARS) return MISS;
        result = {
          v: "unknown",
          transient: false,
          why: "subject-re: the subject is longer than the cap",
        };
      }
    }
    if (body !== undefined) {
      const b = await evalBody(body, message);
      if (b.v === "miss") return MISS;
      if (b.v === "unknown" && result.v === "match") result = b;
    }
    return result;
  };

  const request = (from: string): Row => ({
    slug: o.slug,
    ...(o.tag === undefined ? {} : { tag: o.tag }),
    ...(o.filter === undefined ? {} : { filter: o.filter }),
    after: from,
    timeout: Math.min(Math.max(0, Math.ceil((deadline - d.now()) / 1000)), MAX_SERVER_SECONDS),
    mode: o.none ? "expect_none" : "expect",
  });

  if (o.progress !== undefined) o.progress.skipped = skipped;
  for (let first = true; ; first = false) {
    if (o.progress !== undefined) o.progress.cursor = after;
    // Past the hard stop mail may still be pending: nothing is claimed on it, in either mode (exit 3).
    if (!first && d.now() > hard) {
      return { ok: false, reason: "unreadable", cursor: after, seen: lastSeen, skipped };
    }
    // Once any cursor is known every call and retry carries it: `from` follows the replies.
    const sentAfter = after;
    let from = after;
    const reply = await getWithRetry(d, "/api/messages/expect", {
      key: o.key,
      body: request(from),
      rebody: (r) => {
        // An interrupted call (429/503) still reports what it saw and skipped: keep it.
        if (isRow(r.json)) absorb(r.json);
        from = cursorOf(r) ?? from;
        if (o.progress !== undefined) o.progress.cursor = from;
        return request(from);
      },
      deadline: hard,
      maxRateLimited: Number.POSITIVE_INFINITY,
    });
    if (reply === "deadline") {
      // Out of time before the server could answer: mail may be pending, so nothing is claimed.
      return { ok: false, reason: "unreadable", cursor: from, seen: lastSeen, skipped };
    }
    if (reply.status === 400) {
      const message = isRow(reply.json) ? str(reply.json, "message") : undefined;
      throw new ApiError(400, `Rejected by the server: ${message ?? "bad request"}`);
    }
    if (reply.status !== 200 || !isRow(reply.json)) throw failure(reply, o.key);
    const json = reply.json;
    const cursor = cursorOf(reply);
    if (cursor === undefined) {
      throw new ApiError(200, "The server sent no cursor; stopping rather than risk a gap.");
    }
    const seen = absorb(json);
    lastSeen = seen; // only the last answer's seen (at most 5), as the server contract says
    const link = linkOf(json.link);
    const hitMessage = isRow(json.message) ? json.message : undefined;
    const hitFields = {
      ...(hitMessage === undefined ? {} : { message: hitMessage }),
      ...(typeof json.otp === "string" ? { otp: json.otp } : {}),
      ...(link === undefined ? {} : { link }),
    };
    /**
     * EVERY ending of the call is built here, with the cursor of the last FULLY JUDGED mail: never the server's
     * cursor of a mail that is still being judged locally (that one must be re-read by a resume).
     */
    const end = (
      result: { ok: true } | { ok: false; reason: ExpectReason },
      judged: string,
      withHit = true,
    ): Raw => ({
      ...result,
      ...(withHit ? hitFields : {}),
      cursor: judged,
      seen: lastSeen,
      skipped,
    });
    const reason = str(json, "reason");
    const unreadable = (judged: string): Raw =>
      end({ ok: false, reason: "unreadable" }, judged, false);

    /** An unreadable mail: retry it, or step past it; undefined = go on (`after` is set). */
    const handleUnknown = async (
      mail: SeenMail,
      transient: boolean,
      retryFrom: string,
    ): Promise<Raw | undefined> => {
      if (!transient) {
        skip(mail);
        // Permanent: nothing can ever read it, so it is a skip and the cursor may be its own seq.
        if (o.none) return unreadable(mail.seq);
        after = mail.seq;
        stuck = undefined;
        return undefined;
      }
      stuck =
        stuck?.seq === mail.seq
          ? { seq: mail.seq, attempts: stuck.attempts + 1 }
          : { seq: mail.seq, attempts: 1 };
      if (stuck.attempts >= UNREADABLE_ATTEMPTS) {
        // none never steps past: the cursor stays before the mail so a resume re-reads it.
        if (o.none) return unreadable(retryFrom);
        skip(mail);
        after = mail.seq;
        stuck = undefined;
        return undefined;
      }
      if (d.now() + UNREADABLE_PAUSE_MS >= hard) return unreadable(retryFrom);
      after = retryFrom;
      await d.sleep(UNREADABLE_PAUSE_MS);
      return undefined;
    };

    /** The server's hit (expect) or offender (none), judged by the local rules. */
    const judge = async (
      hit: { ok: true } | { ok: false; reason: ExpectReason },
    ): Promise<Raw | undefined> => {
      // The cursor of a failure is the last mail FULLY judged: if judging this one throws, `--after` re-examines it.
      const seq = hitMessage === undefined ? undefined : int(hitMessage, "seq");
      if (o.progress !== undefined && seq !== undefined) o.progress.cursor = String(seq - 1);
      const local = await evalLocal(hitMessage);
      if (local.v === "match") return end(hit, cursor);
      if (local.v === "miss") {
        after = cursor;
        return undefined;
      }
      const message = hitMessage;
      if (message === undefined || seq === undefined) throw bad();
      // A transient read is retried from just before the mail (seq is an integer: nothing lies between).
      return handleUnknown(unreadableMail(message, local.why), local.transient, String(seq - 1));
    };

    if (json.ok === true) {
      if (o.none) {
        // Nothing matched up to the server's deadline; keep watching if ours is further away.
        if (d.now() < deadline) {
          after = cursor;
          continue;
        }
        return end({ ok: true }, cursor);
      }
      const done = await judge({ ok: true });
      if (done !== undefined) return done;
      continue;
    }

    if (reason === "timeout") {
      if (d.now() < deadline) {
        after = cursor;
        continue;
      }
      return end({ ok: false, reason }, cursor);
    }
    if (reason === "matched") {
      const done = await judge({ ok: false, reason });
      if (done !== undefined) return done;
      continue;
    }
    if (reason === "no_match" || reason === "limit") {
      // The re-wait limit ended this call, not the watch: go on from where it stopped.
      if (cursor !== sentAfter && d.now() < hard) {
        after = cursor;
        continue;
      }
      return end({ ok: false, reason }, cursor);
    }
    if (reason === "unreadable") {
      const last = seen.findLast((e) => e.inconclusive && !e.permanent);
      // Permanent (expect_none stops there, cursor after it): never retried, never a pass.
      if (last === undefined) return unreadable(cursor);
      const done = await handleUnknown(last, true, cursor);
      if (done !== undefined) return done;
      continue;
    }
    throw bad();
  }
}
