import { parseArgs } from "node:util";
import { type ApiClient, ApiError, createClient, failure } from "./api.ts";
import { runBridge } from "./bridge.ts";
import {
  CUSTOM_ORIGIN_KEY_MESSAGE,
  explicitEnvKey,
  KEY_PATTERN,
  keyPrefix,
  MAIL_DOMAIN,
  mayUseStoredKey,
  resolveOrigin,
  VERSION,
} from "./config.ts";
import {
  type ExpectFilter,
  type ExpectMatch,
  type ExpectOutcome,
  type ExpectProgress,
  expectMessage,
  type SeenMail,
} from "./expect.ts";
import { translator } from "./i18n.ts";
import { CLIENTS, type InstallDeps, install } from "./install.ts";
import { login, logout, noteOverride, revokedMessage, whoami } from "./login.ts";
import type { SecretStore } from "./secret-store.ts";
import { int, isRow, type Row, safeText, str, strings, verdictOf } from "./util.ts";
import { waitForMessage } from "./wait.ts";

export interface Io {
  env: Record<string, string | undefined>;
  out: (text: string) => void;
  err: (text: string) => void;
  fetch: typeof fetch;
  store: SecretStore;
  /** The key typed or piped by the user (hidden prompt or stdin). */
  readSecret: () => Promise<string>;
  stdin: AsyncIterable<Uint8Array>;
  writeLine: (line: string) => void;
  install: InstallDeps;
  now: () => number;
  /** Resolves after `ms`; rejects as soon as `signal` aborts (Ctrl-C). */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** A person can answer prompts and approve in a browser (a TTY on stdin and stdout). */
  interactive: boolean;
  /** One line typed by the person; rejects when `signal` aborts. */
  ask: (question: string) => Promise<string>;
  /** Opens a URL in the browser without a shell; false when it could not. */
  openUrl: (url: string) => Promise<boolean>;
  /** Aborted on Ctrl-C. */
  signal: AbortSignal;
  hostname: () => string;
  platform: string;
}

const HELP = `mailmoth ${VERSION}: disposable inboxes for tests and AI agents

  mailmoth login                           connect this machine: approve in the browser, the key is stored here
  mailmoth logout                          revoke this machine's login on the server, then remove the stored key
  mailmoth whoami                          which key is in use (source, name, prefix; never the key itself)
  mailmoth set-secret                      store the API key (hidden prompt, or piped on stdin)
  mailmoth install <claude|codex|antigravity>   register the stdio bridge (the key is never written to a client config)
  mailmoth address new [--slug s]          a fresh slug+run-xxxx@${MAIL_DOMAIN} (nothing is written)
  mailmoth wait --address a [--timeout s] [--after seq] [--otp] [--json]
        waits for the next mail; --otp prints only the code. Without --after it sees mail
        that arrives from now on; with a fresh address use --after 0 to include mail that
        already arrived. Exit 0 found, 2 timeout, 1 error (a timeout prints the cursor).
  mailmoth expect -a <address> [filters] [--none] [--timeout s] [--after seq] [--prior-unverified] [--json]
        waits for a mail that matches, prints its code (or link) on stdout. Filters (all must hold):
          --from <addr|text>  --from-domain <d>  --subject-all <a,b>  --subject-none <x>
          --otp  --otp-length <n>  --link-kind <verify|reset|magic>  --link-host <h>  --clean
          --body-all <a,b>        terms are matched by the server (normalized "contains"), never regex
          --subject-re <regex>  --body-re <regex>   regex runs HERE only, on your CPU, never sent to the
        server; a catastrophic regex of yours can hang this process (inputs are capped: subject 1000
        chars, body 64 KB). --none passes when nothing matches by the timeout.
        A regex that cannot be judged (mail without text, text over the cap, a large message, read
        failed) is never a miss: expect steps past it with a stderr note, --none stops with exit 3.
        Exit 0: a match (expect) or nothing matched, verified (--none). 2: no match by the timeout
        (expect, as wait), or a mail matched (--none). 1: usage error or error. 3: could not verify,
        in both modes: a mail was not examined (unreadable, skipped by the server, re-wait limit,
        out of time near the end); never read it as "nothing matched". A miss prints the cursor.
        --json always has verdict (pass|fail|unverified|error), cursor (null if unknown), skipped and priorNeeded.
        After exit 3 resume with the printed --after; add --prior-unverified when it says so (a mail was not
        examined): a later timeout or --none pass is then exit 3 too, never read as "nothing matched".
  mailmoth messages list [--address a] [--limit n] [--json]
  mailmoth messages get <id> [--json]
  mailmoth mcp                             stdio MCP bridge to ${MAIL_DOMAIN}/mcp using the stored key
`;

class UsageError extends Error {}

/** `slug@mailmoth.dev` or `slug+tag@mailmoth.dev`; the server does the real validation. */
export function parseAddress(address: string): { slug: string; tag: string | undefined } {
  const at = address.lastIndexOf("@");
  const local = at < 0 ? "" : address.slice(0, at);
  if (at < 0 || address.slice(at + 1).toLowerCase() !== MAIL_DOMAIN || local === "") {
    throw new UsageError(`Address must be slug@${MAIL_DOMAIN} or slug+tag@${MAIL_DOMAIN}.`);
  }
  const plus = local.indexOf("+");
  const slug = (plus < 0 ? local : local.slice(0, plus)).toLowerCase();
  const tag = plus < 0 ? undefined : local.slice(plus + 1).toLowerCase();
  if (slug === "" || tag === "") throw new UsageError("Empty slug or tag in the address.");
  return { slug, tag };
}

/** Longest `--otp-length` the server accepts (FILTER_MAX_OTP_LENGTH in core; a test keeps them equal). */
export const OTP_LENGTH_MAX = 32;

function toInt(value: string | undefined, name: string, min: number, max: number, dflt: number) {
  if (value === undefined) return dflt;
  const n = Number(value);
  if (!/^\d+$/.test(value) || n < min || n > max) {
    throw new UsageError(`--${name} must be a whole number from ${min} to ${max}.`);
  }
  return n;
}

/** The key for `origin`: the default origin may use the stored key; any other only MAILMOTH_API_KEY. */
async function keyFor(io: Io, origin: string): Promise<string> {
  if (!mayUseStoredKey(origin)) {
    const explicit = explicitEnvKey(io.env);
    if (explicit === undefined) throw new UsageError(CUSTOM_ORIGIN_KEY_MESSAGE);
    return explicit;
  }
  const key = await io.store.get();
  if (key === undefined) throw new UsageError(translator(io.env)("login.t.nokey"));
  return key;
}

/** `args` are the command's own arguments: with --json the override note is left out. */
async function need(
  io: Io,
  args: string[],
): Promise<{ key: string; client: ApiClient; origin: string }> {
  const origin = resolveOrigin(io.env);
  const key = await keyFor(io, origin);
  if (!args.includes("--json")) await noteOverride(io);
  return { key, origin, client: createClient({ origin, key, fetch: io.fetch, sleep: io.sleep }) };
}

async function setSecret(io: Io, args: string[]): Promise<number> {
  // A key typed as an argument is already in shell history and `ps`: refuse it, never store it.
  if (args.length > 0)
    throw new UsageError(
      "set-secret takes no arguments: type the key at the prompt or pipe it on stdin.",
    );
  const key = await io.readSecret();
  if (!KEY_PATTERN.test(key)) {
    throw new UsageError("That is not a Mailmoth API key (mm_live_ + 43 letters and digits).");
  }
  const where = await io.store.set(key);
  io.out(`Stored ${keyPrefix(key)} in ${where}\n`);
  return 0;
}

async function installCmd(io: Io, args: string[]): Promise<number> {
  const name = args[0];
  const client = CLIENTS.find((c) => c === name);
  if (client === undefined || args.length !== 1) {
    throw new UsageError(`Usage: mailmoth install <${CLIENTS.join("|")}>`);
  }
  const r = await install(client, io.install);
  const head =
    r.action === "unchanged"
      ? "Already up to date"
      : r.action === "created"
        ? "Created"
        : "Updated";
  io.out(`${head}: ${r.file}\n`);
  for (const line of r.lines) io.out(`  ${line}\n`);
  if (r.backup !== undefined) io.out(`  backup: ${r.backup}\n`);
  if ((await io.store.get()) === undefined) {
    io.out("  note: no API key stored yet. Run `mailmoth login` before starting the client.\n");
  }
  if (client === "antigravity") {
    io.out(
      "  note: the Antigravity config format is not verified against a live install; check it in its MCP settings.\n",
    );
  }
  return 0;
}

async function mcpCall(client: ApiClient, key: string, tool: string, args: Row): Promise<Row> {
  // new_address writes nothing (the address is only a name), so a lost connection may be retried.
  const reply = await client.request(
    "POST",
    "/mcp",
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } },
    undefined,
    { retries: tool === "new_address" ? 2 : 0 },
  );
  if (reply.status !== 200) throw failure(reply, key);
  const result = isRow(reply.json) && isRow(reply.json.result) ? reply.json.result : undefined;
  const first =
    result !== undefined && Array.isArray(result.content) ? result.content[0] : undefined;
  const text = isRow(first) ? str(first, "text") : undefined;
  if (result === undefined || text === undefined)
    throw new ApiError(200, "Unexpected server answer.");
  if (result.isError === true) throw new ApiError(200, safeText(text, true));
  const parsed: unknown = JSON.parse(text);
  if (!isRow(parsed)) throw new ApiError(200, "Unexpected server answer.");
  return parsed;
}

async function addressNew(io: Io, args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { slug: { type: "string" } }, strict: true });
  const { key, client } = await need(io, args);
  const out = await mcpCall(
    client,
    key,
    "new_address",
    values.slug === undefined ? {} : { slug: values.slug },
  );
  const address = str(out, "address");
  if (address === undefined) throw new ApiError(200, "Unexpected server answer.");
  io.out(`${safeText(address, true)}\n`);
  return 0;
}

function line(m: Row): string {
  const otps = strings(isRow(m.summary) ? m.summary.otps : undefined);
  return [
    str(m, "id") ?? "",
    String(int(m, "seq") ?? ""),
    new Date(int(m, "receivedAt") ?? 0).toISOString(),
    safeText(str(m, "from") ?? "", true),
    safeText(str(m, "subject") ?? "", true),
    otps.length > 0 ? `otp:${safeText(otps.join(","), true)}` : "",
  ].join("\t");
}

async function waitCmd(io: Io, args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      address: { type: "string" },
      timeout: { type: "string" },
      after: { type: "string" },
      otp: { type: "boolean" },
      json: { type: "boolean" },
    },
    strict: true,
  });
  if (values.address === undefined) throw new UsageError("--address is required.");
  const { slug, tag } = parseAddress(values.address);
  const after = values.after;
  if (after !== undefined && !/^\d+$/.test(after))
    throw new UsageError("--after must be a seq (digits).");
  const { key, client } = await need(io, args);
  const out = await waitForMessage(
    { client, now: io.now, sleep: io.sleep },
    {
      slug,
      tag,
      after,
      timeoutMs: toInt(values.timeout, "timeout", 1, 600, 60) * 1000,
      otp: values.otp === true,
      key,
    },
  );
  if (out.kind === "timeout") {
    io.err(`timeout${out.cursor === undefined ? "" : ` cursor=${out.cursor}`}\n`);
    return 2;
  }
  if (values.otp === true && out.otp !== undefined) io.out(`${safeText(out.otp, true)}\n`);
  else if (values.json === true) io.out(`${JSON.stringify(out.message)}\n`);
  else io.out(`${line(out.message)}\n`);
  return 0;
}

const EXPECT_OPTIONS = {
  address: { type: "string", short: "a" },
  from: { type: "string" },
  "from-domain": { type: "string" },
  "subject-all": { type: "string", multiple: true },
  "subject-none": { type: "string", multiple: true },
  otp: { type: "boolean" },
  "otp-length": { type: "string" },
  "link-kind": { type: "string" },
  "link-host": { type: "string" },
  clean: { type: "boolean" },
  "body-all": { type: "string", multiple: true },
  none: { type: "boolean" },
  "prior-unverified": { type: "boolean" },
  timeout: { type: "string" },
  after: { type: "string" },
  json: { type: "boolean" },
  "subject-re": { type: "string" },
  "body-re": { type: "string" },
} as const;

const MAX_REGEX_SOURCE = 500;

/** "a,b" and repeated flags both give terms. */
function terms(values: string[] | undefined, flag: string): string[] | undefined {
  if (values === undefined) return undefined;
  const out = values.flatMap((v) => v.split(",").map((t) => t.trim()));
  if (out.length === 0 || out.some((t) => t === ""))
    throw new UsageError(`--${flag} has an empty term.`);
  return out;
}

function regexOf(source: string | undefined, flag: string): RegExp | undefined {
  if (source === undefined) return undefined;
  if (source.length > MAX_REGEX_SOURCE) {
    throw new UsageError(`--${flag} is longer than ${MAX_REGEX_SOURCE} characters.`);
  }
  try {
    return new RegExp(source, "i");
  } catch {
    throw new UsageError(`--${flag} is not a valid regular expression.`);
  }
}

const parseExpect = (args: string[]) =>
  parseArgs({ args, options: EXPECT_OPTIONS, strict: true }).values;
type ExpectValues = ReturnType<typeof parseExpect>;

/** The structured filter the server evaluates; undefined = any mail. Regexes are never part of it. */
function filterOf(v: ExpectValues): ExpectFilter | undefined {
  const match: ExpectMatch = {};
  const from: NonNullable<ExpectMatch["from"]> = {};
  if (v.from !== undefined) {
    if (v.from.includes("@")) from.is = v.from;
    else from.contains = v.from;
  }
  if (v["from-domain"] !== undefined) from.domain = v["from-domain"];
  if (Object.keys(from).length > 0) match.from = from;
  const all = terms(v["subject-all"], "subject-all");
  const none = terms(v["subject-none"], "subject-none");
  if (all !== undefined || none !== undefined) {
    match.subject = {
      ...(all === undefined ? {} : { all }),
      ...(none === undefined ? {} : { none }),
    };
  }
  const otp: NonNullable<ExpectMatch["otp"]> = {};
  if (v.otp === true) otp.present = true;
  if (v["otp-length"] !== undefined)
    otp.length = toInt(v["otp-length"], "otp-length", 1, OTP_LENGTH_MAX, 6);
  if (Object.keys(otp).length > 0) match.otp = otp;
  const link: NonNullable<ExpectMatch["link"]> = {};
  const kind = v["link-kind"];
  if (kind !== undefined) {
    if (kind !== "verify" && kind !== "reset" && kind !== "magic") {
      throw new UsageError("--link-kind must be verify, reset or magic.");
    }
    link.kind = kind;
  }
  if (v["link-host"] !== undefined) link.host = v["link-host"];
  if (v.clean === true) link.verdict = "clean";
  if (Object.keys(link).length > 0) match.link = link;
  const body = terms(v["body-all"], "body-all");
  if (body !== undefined) match.body = { all: body };
  return Object.keys(match).length === 0 ? undefined : { match };
}

/** The value a script wants: the code, else the link; `--link-*`/`--clean` without `--otp` prefers the link. */
function pick(out: ExpectOutcome, v: ExpectValues): string | undefined {
  const wantLink =
    v.otp !== true &&
    (v["link-kind"] !== undefined || v["link-host"] !== undefined || v.clean === true);
  const first = wantLink ? out.link?.url : out.otp;
  return first ?? (wantLink ? out.otp : out.link?.url);
}

// Like `wait`: 0 found, 2 timeout / no match, 1 error; 3 = a mail could not be examined.
const EXIT = { match: 0, error: 1, miss: 2, unverified: 3 } as const;
/** The exit code comes from the result's single `verdict` field, nothing else. */
const EXIT_OF = {
  pass: EXIT.match,
  fail: EXIT.miss,
  unverified: EXIT.unverified,
  error: EXIT.error,
} as const;

/** Every skipped mail was never examined: name it with its seq so the caller can resume with --after. */
function warnSkipped(io: Io, skipped: SeenMail[]): void {
  for (const s of skipped) {
    const subject = safeText(Array.from(s.subject).slice(0, 60).join(""), true);
    io.err(
      `mailmoth: mail NOT examined (skipped): seq=${safeText(s.seq, true)} id=${safeText(s.id, true)}${subject === "" ? "" : ` "${subject}"`} (resume with --after ${safeText(s.seq, true)} --prior-unverified)\n`,
    );
  }
}

async function expectCmd(io: Io, args: string[]): Promise<number> {
  const progress: ExpectProgress = { skipped: [] };
  try {
    const v = parseExpect(args);
    if (v.address === undefined) throw new UsageError("--address (-a) is required.");
    const { slug, tag } = parseAddress(v.address);
    if (v.after !== undefined && !/^\d+$/.test(v.after)) {
      throw new UsageError("--after must be a seq (digits).");
    }
    const filter = filterOf(v);
    const subject = regexOf(v["subject-re"], "subject-re");
    const body = regexOf(v["body-re"], "body-re");
    const timeoutMs = toInt(v.timeout, "timeout", 0, 600, 30) * 1000;
    const { key, client } = await need(io, args);
    const out = await expectMessage(
      { client, now: io.now, sleep: io.sleep },
      {
        slug,
        tag,
        filter,
        after: v.after,
        timeoutMs,
        none: v.none === true,
        prior: v["prior-unverified"] === true,
        ...(subject === undefined ? {} : { subject }),
        ...(body === undefined ? {} : { body }),
        key,
        progress,
      },
    );
    warnSkipped(io, out.skipped);
    if (out.verdict === "unverified") {
      io.err(
        `mailmoth: unverified: resume with --after ${out.cursor ?? "<cursor>"}${out.priorNeeded ? " --prior-unverified" : ""}\n`,
      );
    }
    if (v.json === true) io.out(`${JSON.stringify({ ...out, cursor: out.cursor ?? null })}\n`);
    if (out.ok) {
      const value = pick(out, v);
      if (v.json !== true && value !== undefined) io.out(`${safeText(value, true)}\n`);
      else if (v.json !== true && out.message !== undefined) io.out(`${line(out.message)}\n`);
      return EXIT_OF[out.verdict];
    }
    const cursor = out.cursor === undefined ? "" : ` cursor=${out.cursor}`;
    for (const e of out.seen) {
      io.err(
        `  seen ${safeText(e.from, true)} "${safeText(e.subject, true)}": ${safeText(e.failed, true)}\n`,
      );
    }
    io.err(`${out.reason}${cursor}\n`);
    return EXIT_OF[out.verdict];
  } catch (e) {
    const { line, message } = await explain(io, e);
    io.err(line);
    // The last known cursor and every skipped mail survive the error (resume with --after).
    warnSkipped(io, progress.skipped);
    const priorNeeded = args.includes("--prior-unverified") || progress.skipped.length > 0;
    if (progress.cursor !== undefined) {
      io.err(
        `cursor=${progress.cursor}${priorNeeded ? " (resume with --after and --prior-unverified)" : ""}\n`,
      );
    }
    if (args.includes("--json")) {
      io.out(
        `${JSON.stringify({ ok: false, reason: "error", verdict: "error", error: message, cursor: progress.cursor ?? null, skipped: progress.skipped, priorNeeded })}\n`,
      );
    }
    return EXIT_OF.error;
  }
}

async function messagesCmd(io: Io, args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  const { key, client } = await need(io, rest);
  if (sub === "list") {
    const { values } = parseArgs({
      args: rest,
      options: {
        address: { type: "string" },
        limit: { type: "string" },
        json: { type: "boolean" },
      },
      strict: true,
    });
    const q = new URLSearchParams({ limit: String(toInt(values.limit, "limit", 1, 50, 25)) });
    if (values.address !== undefined) {
      const { slug, tag } = parseAddress(values.address);
      q.set("slug", slug);
      if (tag !== undefined) q.set("tag", tag);
    }
    const r = await client.request("GET", `/api/messages?${q.toString()}`, undefined, undefined, {
      retries: 2,
    });
    if (r.status !== 200 || !isRow(r.json) || !Array.isArray(r.json.items)) throw failure(r, key);
    const items = r.json.items.filter(isRow);
    io.out(
      values.json === true
        ? `${JSON.stringify(items)}\n`
        : items.map((m) => `${line(m)}\n`).join(""),
    );
    return 0;
  }
  if (sub === "get") {
    const { values, positionals } = parseArgs({
      args: rest,
      options: { json: { type: "boolean" } },
      allowPositionals: true,
      strict: true,
    });
    const id = positionals[0];
    if (id === undefined || positionals.length !== 1 || !/^[0-9a-f-]{8,64}$/i.test(id)) {
      throw new UsageError("Usage: mailmoth messages get <id>");
    }
    const r = await client.request("GET", `/api/messages/${id}`, undefined, undefined, {
      retries: 2,
    });
    if (r.status !== 200 || !isRow(r.json)) throw failure(r, key);
    if (values.json === true) {
      io.out(`${JSON.stringify(r.json)}\n`);
      return 0;
    }
    const m = r.json;
    const extracted = isRow(m.extracted) ? m.extracted : {};
    const links = Array.isArray(extracted.links) ? extracted.links.filter(isRow) : [];
    io.out(`${line(m)}\n`);
    for (const otp of strings(extracted.otps)) io.out(`otp: ${safeText(otp, true)}\n`);
    for (const l of links)
      io.out(
        `link (${safeText(str(l, "kind") ?? "", true)}, ${verdictOf(l.verdict)}): ${safeText(str(l, "url") ?? "", true)}\n`,
      );
    io.out(`\n${safeText(str(m, "text") ?? "")}\n`);
    return 0;
  }
  throw new UsageError("Usage: mailmoth messages list|get");
}

async function mcpBridge(io: Io): Promise<number> {
  const origin = resolveOrigin(io.env);
  const key = await keyFor(io, origin);
  await runBridge(io.stdin, {
    mcpUrl: `${origin}/mcp`,
    key,
    fetch: io.fetch,
    write: io.writeLine,
    unauthorized: async () => (await revokedMessage(io))?.replace("\n", " "),
  });
  return 0;
}

/** What to print for a failure. A 401 on this machine's own login says the machine was disconnected. */
async function explain(io: Io, e: unknown): Promise<{ line: string; message: string }> {
  if (e instanceof ApiError && e.status === 401) {
    const revoked = await revokedMessage(io);
    if (revoked !== undefined)
      return { line: `✗ ${revoked}\n`, message: revoked.split("\n")[0] ?? "" };
  }
  const message = safeText(e instanceof Error ? e.message : "Unexpected error.", true);
  return { line: `mailmoth: ${message}\n`, message };
}

/** Runs one command; returns the exit code. Errors become one line on stderr, never a stack or the key. */
export async function run(argv: string[], io: Io): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case undefined:
      case "help":
      case "--help":
      case "-h":
        io.out(`${HELP}\n${translator(io.env)("help.key")}\n`);
        return 0;
      case "--version":
      case "-v":
        io.out(`${VERSION}\n`);
        return 0;
      case "login":
        if (rest.length > 0) throw new UsageError("mailmoth login takes no arguments.");
        return await login(io);
      case "logout":
        if (rest.length > 0) throw new UsageError("mailmoth logout takes no arguments.");
        return await logout(io);
      case "whoami":
        if (rest.length > 0) throw new UsageError("mailmoth whoami takes no arguments.");
        return await whoami(io);
      case "set-secret":
        return await setSecret(io, rest);
      case "install":
        return await installCmd(io, rest);
      case "address":
        if (rest[0] === "new") return await addressNew(io, rest.slice(1));
        throw new UsageError("Usage: mailmoth address new");
      case "wait":
        return await waitCmd(io, rest);
      case "expect":
        return await expectCmd(io, rest);
      case "messages":
        return await messagesCmd(io, rest);
      case "mcp":
        return await mcpBridge(io);
      default:
        throw new UsageError(`Unknown command: ${safeText(cmd, true)}. Try \`mailmoth --help\`.`);
    }
  } catch (e) {
    io.err((await explain(io, e)).line);
    return 1;
  }
}
