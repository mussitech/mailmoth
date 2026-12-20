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
import { CLIENTS, type InstallDeps, install } from "./install.ts";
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
  sleep: (ms: number) => Promise<void>;
}

const HELP = `mailmoth ${VERSION}: disposable inboxes for tests and AI agents

  mailmoth set-secret                      store the API key (hidden prompt, or piped on stdin)
  mailmoth install <claude|codex|antigravity>   register the stdio bridge (the key is never written to a client config)
  mailmoth address new [--slug s]          a fresh slug+run-xxxx@${MAIL_DOMAIN} (nothing is written)
  mailmoth wait --address a [--timeout s] [--after seq] [--otp] [--json]
        waits for the next mail; --otp prints only the code. Without --after it sees mail
        that arrives from now on; with a fresh address use --after 0 to include mail that
        already arrived. Exit 0 found, 2 timeout, 1 error (a timeout prints the cursor).
  mailmoth messages list [--address a] [--limit n] [--json]
  mailmoth messages get <id> [--json]
  mailmoth mcp                             stdio MCP bridge to ${MAIL_DOMAIN}/mcp using the stored key

Key: MAILMOTH_API_KEY, else the OS keychain, else a 0600 file in the config dir.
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
  if (key === undefined)
    throw new UsageError("No API key stored. Run `mailmoth set-secret` first.");
  return key;
}

async function need(io: Io): Promise<{ key: string; client: ApiClient; origin: string }> {
  const origin = resolveOrigin(io.env);
  const key = await keyFor(io, origin);
  return { key, origin, client: createClient({ origin, key, fetch: io.fetch }) };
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
    io.out(
      "  note: no API key stored yet. Run `mailmoth set-secret` before starting the client.\n",
    );
  }
  if (client === "antigravity") {
    io.out(
      "  note: the Antigravity config format is not verified against a live install; check it in its MCP settings.\n",
    );
  }
  return 0;
}

async function mcpCall(client: ApiClient, key: string, tool: string, args: Row): Promise<Row> {
  const reply = await client.request("POST", "/mcp", {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: tool, arguments: args },
  });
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
  const { key, client } = await need(io);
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
  const { key, client } = await need(io);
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

async function messagesCmd(io: Io, args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  const { key, client } = await need(io);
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
    const r = await client.request("GET", `/api/messages?${q.toString()}`);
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
    const r = await client.request("GET", `/api/messages/${id}`);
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
  });
  return 0;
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
        io.out(HELP);
        return 0;
      case "--version":
      case "-v":
        io.out(`${VERSION}\n`);
        return 0;
      case "set-secret":
        return await setSecret(io, rest);
      case "install":
        return await installCmd(io, rest);
      case "address":
        if (rest[0] === "new") return await addressNew(io, rest.slice(1));
        throw new UsageError("Usage: mailmoth address new");
      case "wait":
        return await waitCmd(io, rest);
      case "messages":
        return await messagesCmd(io, rest);
      case "mcp":
        return await mcpBridge(io);
      default:
        throw new UsageError(`Unknown command: ${safeText(cmd, true)}. Try \`mailmoth --help\`.`);
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : "Unexpected error.";
    io.err(`mailmoth: ${safeText(message, true)}\n`);
    return 1;
  }
}
