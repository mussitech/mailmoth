import { ApiError, type ApiReply, createClient, retryAfterSeconds } from "./api.ts";
import type { Io } from "./cli.ts";
import {
  explicitEnvKey,
  KEY_PATTERN,
  keyHash,
  mayUseStoredKey,
  resolveOrigin,
  VERSION,
} from "./config.ts";
import { localeOf, type Translate, translator } from "./i18n.ts";
import { type LoginMeta, StoreError } from "./secret-store.ts";
import { int, isRow, type Row, safeText, str } from "./util.ts";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const REQUEST_TIMEOUT_MS = 15_000;
const EXIT_CANCELLED = 130;
/** Tries of the start call on a network error or a 5xx (a repeated start is harmless: an unanswered one expires). */
const START_ATTEMPTS = 3;

/** `mm_live_` + 43 base62 characters from the CSPRNG; rejection sampling keeps every character equally likely. */
export function generateKey(): string {
  let body = "";
  while (body.length < 43) {
    for (const b of crypto.getRandomValues(new Uint8Array(64))) {
      if (b < 248 && body.length < 43) body += BASE62.charAt(b % 62);
    }
  }
  return `mm_live_${body}`;
}

/** The server's own rule for the suggested name, applied here so the terminal shows what it will see. */
export function deviceName(hostname: string): string {
  const name = hostname
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24)
    .replace(/-+$/g, "");
  return name.length < 2 ? "device" : name;
}

/** A URL the server sent, accepted only on the configured origin and without credentials. */
export function trustedUrl(raw: unknown, origin: string): URL | undefined {
  if (typeof raw !== "string" || raw.length > 300) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.origin !== origin || url.username !== "" || url.password !== "") return undefined;
  return url;
}

interface Started {
  deviceCode: string;
  userCode: string;
  page: URL;
  pageWithCode: URL;
  expiresIn: number;
  interval: number;
}

/** The parsed answer, or the name of the field that was not what the contract says (for the diagnostic line). */
export function parseStarted(json: unknown, origin: string): Started | string {
  if (!isRow(json)) return "body";
  const deviceCode = str(json, "device_code");
  const userCode = str(json, "user_code");
  const page = trustedUrl(json.verification_uri, origin);
  const pageWithCode = trustedUrl(json.verification_uri_complete, origin);
  // The server's own secrets are base64url (A-Z a-z 0-9 - _), 43 characters; accept the family, not one length.
  if (deviceCode === undefined || !/^[0-9A-Za-z_-]{20,128}$/.test(deviceCode)) return "device_code";
  if (userCode === undefined || !/^[2-9A-Z]{4}-[2-9A-Z]{4}$/.test(userCode)) return "user_code";
  if (page === undefined) return "verification_uri";
  if (pageWithCode === undefined) return "verification_uri_complete";
  const expiresIn = int(json, "expires_in");
  const interval = int(json, "interval");
  return {
    deviceCode,
    userCode,
    page,
    pageWithCode,
    expiresIn: expiresIn !== undefined && expiresIn >= 1 && expiresIn <= 3600 ? expiresIn : 600,
    interval: interval !== undefined && interval >= 1 && interval <= 60 ? interval : 5,
  };
}

const clock = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

const bound = (io: Io, ms = REQUEST_TIMEOUT_MS) =>
  AbortSignal.any([io.signal, AbortSignal.timeout(ms)]);

type Outcome =
  | { kind: "approved"; name: string; keyId: string; account: string | undefined }
  | { kind: "refused" | "expired" | "cancelled" | "unknown" }
  | { kind: "bad"; detail: string };

/**
 * One poll in flight at a time, never faster than the server's interval; slow_down only slows down.
 * Network errors, 5xx and any 429 are waited out until the deadline plus one last poll, because the
 * user may approve during a short outage and the server would already have created the key.
 * Ending without a clear answer is "unknown": the login may have been approved.
 */
async function pollForApproval(io: Io, origin: string, s: Started): Promise<Outcome> {
  const client = createClient({ origin, fetch: io.fetch });
  const deadline = io.now() + s.expiresIn * 1000;
  let interval = s.interval;
  let waitS = interval;
  for (;;) {
    const remaining = Math.max(deadline - io.now(), 0);
    try {
      await io.sleep(Math.min(waitS * 1000, remaining + 1000), io.signal);
    } catch {
      return { kind: "cancelled" };
    }
    if (io.signal.aborted) return { kind: "cancelled" };
    // A poll after the lifetime still sees an approval made in time; anything else is expiry.
    const last = io.now() >= deadline;
    let reply: ApiReply;
    try {
      reply = await client.request(
        "POST",
        "/auth/device/token",
        { device_code: s.deviceCode },
        bound(io),
      );
    } catch {
      if (io.signal.aborted) return { kind: "cancelled" };
      if (last) return { kind: "unknown" };
      waitS = interval;
      continue;
    }
    const code = isRow(reply.json) ? str(reply.json, "error") : undefined;
    const given = isRow(reply.json) ? int(reply.json, "interval") : undefined;
    const asked = given !== undefined && given >= 1 && given <= 60 ? given : undefined;
    if (reply.status === 200) {
      const body = reply.json;
      const name = isRow(body) ? str(body, "name") : undefined;
      const keyId = isRow(body) ? str(body, "key_id") : undefined;
      if (isRow(body) && body.status === "approved" && name !== undefined && keyId !== undefined) {
        return { kind: "approved", name, keyId, account: accountOf(body) };
      }
      return { kind: "bad", detail: "HTTP 200, answer" };
    }
    if (reply.status === 403 && code === "access_denied") return { kind: "refused" };
    if (reply.status === 410) return { kind: "expired" };
    if (reply.status === 202) {
      interval = Math.max(interval, asked ?? interval);
      waitS = interval;
    } else if (reply.status === 429 && code === "slow_down") {
      interval = asked !== undefined && asked > interval ? asked : interval + 5;
      waitS = Math.max(interval, retryAfterSeconds(reply.headers));
    } else if (reply.status === 429 || reply.status === 403 || reply.status >= 500) {
      // rate_limited, a block page (a 403 that is not access_denied), or a server in trouble: wait and try again.
      waitS = Math.max(interval, retryAfterSeconds(reply.headers));
    } else {
      return { kind: "bad", detail: `HTTP ${reply.status}` };
    }
    if (last) return { kind: reply.status === 202 ? "expired" : "unknown" };
  }
}

/** The masked account e-mail the server shows for the approval, as text; absent when it sends none. */
function accountOf(body: Row): string | undefined {
  const raw = str(body, "account") ?? str(body, "email");
  const text = raw === undefined ? "" : safeText(raw, true).slice(0, 254);
  return text === "" ? undefined : text;
}

const yes = (answer: string) => /^(y|yes|s|sim)$/i.test(answer.trim());

const row = (label: string, value: string, width: number) => `${label.padEnd(width)}${value}\n`;

function stored(t: Translate, where: string, prefix: string): string {
  return where === "macOS Keychain"
    ? t("login.t.stored", { p: prefix })
    : t("login.t.stored.in", { p: prefix, w: where });
}

export async function login(io: Io): Promise<number> {
  const t = translator(io.env);
  const origin = resolveOrigin(io.env);
  if (!mayUseStoredKey(origin)) {
    io.err(`${t("login.t.origin")}\n`);
    return 1;
  }
  if (!io.interactive || (io.env.CI ?? "") !== "") {
    io.err(`${t("login.t.nontty")}\n${t("login.t.ci")}\n`);
    return 1;
  }
  try {
    return await loginFlow(io, t, origin);
  } catch (e) {
    if (io.signal.aborted) {
      io.err(`${t("login.t.cancelled")}\n`);
      return EXIT_CANCELLED;
    }
    throw e;
  }
}

/** Why the store failed, in the user's language (a store error has a code; anything else shows its text). */
function storeReason(t: Translate, e: unknown): string {
  if (e instanceof StoreError) return t(`store.err.${e.code}`);
  return safeText(e instanceof Error ? e.message : "unknown error", true);
}

/** Keys the other store held: they are gone from this machine now, so say they still need revoking. */
function extraNote(t: Translate, keys: string[]): string {
  return keys.map((k) => `${t("login.t.extra", { p: `${k.slice(0, 12)}…` })}\n`).join("");
}

async function loginFlow(io: Io, t: Translate, origin: string): Promise<number> {
  const current = await io.store.getStored();
  const extras = await io.store.extraKeys();
  let replaces: string | undefined;
  if (current !== undefined) {
    const meta = await io.store.login(current);
    const prefix = `${current.slice(0, 12)}…`;
    const question =
      meta === undefined
        ? t("login.t.again.key", { p: prefix })
        : t("login.t.again.login", { n: safeText(meta.name, true), p: prefix });
    if (!yes(await io.ask(question))) {
      io.out(`${t("login.t.kept")}\n`);
      return 0;
    }
    if (KEY_PATTERN.test(current)) replaces = keyHash(current);
  }

  const suggested = deviceName(io.hostname());
  const client = createClient({ origin, fetch: io.fetch });
  let key = "";
  let started: Started | undefined;
  let failure = "";
  for (let attempt = 1; started === undefined; attempt++) {
    // A new request each time, with a new key: a start that was lost on the way expires alone.
    key = generateKey();
    let retry = false;
    try {
      const reply = await client.request(
        "POST",
        "/auth/device/start",
        {
          key_hash: keyHash(key),
          key_prefix: key.slice(0, 12),
          name: suggested,
          client_version: VERSION,
          platform: io.platform,
          locale: localeOf(io.env),
          ...(replaces === undefined ? {} : { replaces_key_hash: replaces }),
        },
        bound(io),
      );
      if (reply.status === 429 || reply.status === 503) {
        io.err(`${t("login.t.limit", { s: String(retryAfterSeconds(reply.headers)) })}\n`);
        return 1;
      }
      if (reply.status >= 500) {
        retry = true;
        failure = `HTTP ${reply.status}`;
      } else {
        const parsed = reply.status === 201 ? parseStarted(reply.json, origin) : undefined;
        if (typeof parsed === "object") started = parsed;
        else failure = `HTTP ${reply.status}${parsed === undefined ? "" : `, ${parsed}`}`;
        if (started === undefined) break;
      }
    } catch (e) {
      if (io.signal.aborted) throw e;
      if (e instanceof ApiError) {
        failure = `HTTP ${e.status}`;
        break;
      }
      retry = true;
      failure = "offline";
    }
    if (started !== undefined) break;
    if (!retry || attempt >= START_ATTEMPTS) {
      io.err(
        `${failure === "offline" ? t("login.t.offline") : t("login.t.bad", { d: failure })}\n`,
      );
      return 1;
    }
    await io.sleep(500 * attempt, io.signal);
  }
  if (started === undefined) {
    io.err(`${t("login.t.bad", { d: failure })}\n`);
    return 1;
  }

  const width = Math.max(t("login.t.code").length, t("login.t.page").length) + 2;
  io.out(`${t("login.t.name", { n: suggested })}\n\n`);
  const opened = await io.openUrl(started.pageWithCode.href);
  if (opened) {
    io.out(row(t("login.t.code"), started.userCode, width));
    io.out(row(t("login.t.page"), started.pageWithCode.href, width));
    io.out(`\n${t("login.t.opening")}\n`);
  } else {
    io.out(`! ${t("login.t.nobrowser")}\n${t("login.t.nb2")}\n\n`);
    io.out(row(t("login.t.page"), started.page.href, width));
    io.out(row(t("login.t.code"), started.userCode, width));
  }
  io.out(`${t("login.t.wait", { m: clock(started.expiresIn) })}\n`);
  if (!opened) io.out(`\n${t("login.t.ci")}\n`);

  const outcome = await pollForApproval(io, origin, started);
  switch (outcome.kind) {
    case "cancelled":
      // The request exists on the server: it may be approved right now, so never say only "nothing saved".
      io.err(`\n${t("login.t.cancelled")}\n${t("login.t.maybe")}\n`);
      return EXIT_CANCELLED;
    case "refused":
      io.err(`\n✗ ${t("login.t.refused")}\n${t("login.t.retry")}\n`);
      return 1;
    case "expired":
      io.err(
        `\n✗ ${t("login.t.expired", { c: started.userCode })}\n${t("login.t.limit.hint")}\n${t("login.t.retry2")}\n`,
      );
      return 1;
    case "unknown":
      io.err(`\n✗ ${t("login.t.offline")}\n${t("login.t.maybe")}\n${t("login.t.retry")}\n`);
      return 1;
    case "bad":
      io.err(`\n✗ ${t("login.t.bad", { d: outcome.detail })}\n${t("login.t.retry")}\n`);
      return 1;
    case "approved":
      break;
  }

  // Only now does the key leave memory: the server holds its hash, the approval is done.
  const name = safeText(outcome.name, true);
  const meta: LoginMeta = { name, keyId: outcome.keyId, prefix: key.slice(0, 12) };
  const prefix = `${meta.prefix}…`;
  let where: string;
  try {
    where = await io.store.set(key, meta);
  } catch (e) {
    const reason = storeReason(t, e);
    io.err(`\n✗ ${t("login.t.savefail", { n: name, r: reason })}\n`);
    return 1;
  }
  io.out(`\n✓ ${t("login.t.ok", { n: name })}\n`);
  io.err(extraNote(t, extras));
  if (outcome.account !== undefined) {
    io.out(`${t("login.t.account", { a: outcome.account })}\n${t("login.t.account.warn")}\n`);
  }
  io.out(`${stored(t, where, prefix)}\n`);
  io.out(`${t("login.t.manage")}\n\n${t("login.t.try")}: mailmoth address new\n`);
  if (explicitEnvKey(io.env) !== undefined) io.err(`${t("login.t.env.note", { n: name })}\n`);
  return 0;
}

export async function logout(io: Io): Promise<number> {
  const t = translator(io.env);
  const origin = resolveOrigin(io.env);
  if (!mayUseStoredKey(origin)) {
    io.err(`${t("login.t.origin")}\n`);
    return 1;
  }
  const key = await io.store.getStored();
  if (key === undefined) {
    io.out(`${t(explicitEnvKey(io.env) === undefined ? "login.o.none" : "login.o.envonly")}\n`);
    return 0;
  }
  const extras = await io.store.extraKeys();
  const meta = await io.store.login(key);
  const prefix = `${key.slice(0, 12)}…`;
  let status: number;
  try {
    const reply = await createClient({ origin, key, fetch: io.fetch }).request(
      "DELETE",
      "/api/keys/self",
      undefined,
      bound(io),
    );
    status = reply.status;
  } catch {
    io.err(`${t("login.o.offline", { p: prefix })}\n`);
    return 1;
  }
  if (status === 403) {
    io.err(`${t("login.o.manual", { p: prefix })}\n`);
    return 1;
  }
  if (status === 401) {
    // 401 is also what an old server, a rollback or a suspended account answers for this route:
    // the key counts as revoked only if a second route refuses it too.
    try {
      const probe = await createClient({ origin, key, fetch: io.fetch }).request(
        "GET",
        "/api/slugs",
        undefined,
        bound(io),
      );
      if (probe.status !== 401) {
        io.err(`${t("login.o.notaccepted", { p: prefix })}\n`);
        return 1;
      }
    } catch {
      io.err(`${t("login.o.offline", { p: prefix })}\n`);
      return 1;
    }
  } else if (status !== 204) {
    io.err(`${t("login.o.error", { s: String(status), p: prefix })}\n`);
    return 1;
  }
  try {
    await io.store.remove();
  } catch (e) {
    const reason = storeReason(t, e);
    io.err(`${t("login.o.removefail", { p: prefix, r: reason })}\n`);
    return 1;
  }
  io.err(extraNote(t, extras));
  if (status === 401) io.out(`${t("login.o.gone", { p: prefix })}\n`);
  else if (meta === undefined) io.out(`${t("login.o.done.anon", { p: prefix })}\n`);
  else io.out(`${t("login.o.done", { n: safeText(meta.name, true), p: prefix })}\n`);
  if (explicitEnvKey(io.env) !== undefined) io.err(`${t("login.o.envleft")}\n`);
  return 0;
}

/** The part of a key that may be shown; a value that is not a key shows nothing of itself. */
const shown = (key: string) => (KEY_PATTERN.test(key) ? `${key.slice(0, 12)}…` : undefined);

interface SelfInfo {
  name: string | undefined;
  type: "device" | "manual" | undefined;
  readOnly: boolean;
  account: string | undefined;
}

/** `GET /api/keys/self`: what the server knows about the key in use. Any failure (offline, no such route yet) is just "no info". */
async function selfInfo(io: Io, origin: string, key: string): Promise<SelfInfo | undefined> {
  try {
    const r = await createClient({ origin, key, fetch: io.fetch }).request(
      "GET",
      "/api/keys/self",
      undefined,
      bound(io, 5000),
    );
    if (r.status !== 200 || !isRow(r.json)) return undefined;
    const name = str(r.json, "name");
    const type = r.json.type === "device" || r.json.type === "manual" ? r.json.type : undefined;
    const scopes = r.json.scopes;
    const ro = isRow(scopes) ? scopes.readOnly : undefined;
    return {
      name: name === undefined ? undefined : safeText(name, true).slice(0, 40),
      type,
      readOnly: ro === true,
      account: accountOf(r.json),
    };
  } catch {
    return undefined;
  }
}

export async function whoami(io: Io): Promise<number> {
  const t = translator(io.env);
  const origin = resolveOrigin(io.env);
  const env = explicitEnvKey(io.env);
  const keptKey = mayUseStoredKey(origin) ? await io.store.getStored() : undefined;
  const kept = keptKey === undefined ? undefined : await io.store.login(keptKey);
  const active = env ?? keptKey;
  if (active === undefined) {
    io.err(`${t("login.t.nokey")}\n`);
    return 1;
  }
  const info = KEY_PATTERN.test(active) ? await selfInfo(io, origin, active) : undefined;
  const typeText = (type: "device" | "manual" | undefined) =>
    type === undefined
      ? ""
      : ` (${t(type === "device" ? "login.t.whoami.type.device" : "login.t.whoami.type.manual")})`;
  /** `assumeManual`: a key kept by set-secret is manual by definition; one from the environment is unknown. */
  const label = (key: string, m: LoginMeta | undefined, from?: SelfInfo, assumeManual = false) => {
    const p = shown(key);
    if (p === undefined) return t("login.t.whoami.notkey");
    const name = from?.name ?? (m === undefined ? undefined : safeText(m.name, true));
    const type = from?.type ?? (m !== undefined ? "device" : assumeManual ? "manual" : undefined);
    const ro = from?.readOnly === true ? ` [${t("login.t.whoami.ro")}]` : "";
    return name === undefined ? `${p}${typeText(type)}${ro}` : `${name}${typeText(type)} ${p}${ro}`;
  };
  const w =
    Math.max(
      ...(
        [
          "login.t.whoami.key",
          "login.t.whoami.src",
          "login.t.whoami.login",
          "login.t.whoami.account",
        ] as const
      ).map((k) => t(k).length),
    ) + 2;
  const account = () => {
    if (info?.account !== undefined) io.out(row(t("login.t.whoami.account"), info.account, w));
  };
  if (env !== undefined) {
    // The same key exported and stored is not an override: it is the login itself.
    const same = keptKey === env;
    io.out(row(t("login.t.whoami.key"), label(env, same ? kept : undefined, info, same), w));
    const overrides = keptKey !== undefined && !same && kept !== undefined;
    io.out(
      row(
        t("login.t.whoami.src"),
        t(overrides ? "login.t.whoami.src.env" : "login.t.whoami.src.envonly"),
        w,
      ),
    );
    account();
    if (keptKey !== undefined && !same) {
      io.out(
        row(
          t("login.t.whoami.login"),
          `${label(keptKey, kept, undefined, true)} · ${t("login.t.whoami.ign")}`,
          w,
        ),
      );
      if (kept !== undefined) io.out(`\n${t("login.t.whoami.fix")}\n`);
    }
    return 0;
  }
  if (keptKey === undefined) return 1;
  io.out(row(t("login.t.whoami.key"), label(keptKey, kept, info, true), w));
  io.out(
    row(
      t("login.t.whoami.src"),
      t(kept === undefined ? "login.t.whoami.src.secret" : "login.t.whoami.src.login"),
      w,
    ),
  );
  account();
  return 0;
}

/**
 * One stderr line when MAILMOTH_API_KEY overrides a login kept on this machine. Never on stdout,
 * never for `mcp` or `--json`, and never a reason to fail the command.
 */
export async function noteOverride(io: Io): Promise<void> {
  const env = explicitEnvKey(io.env);
  if (env === undefined) return;
  try {
    if (!mayUseStoredKey(resolveOrigin(io.env))) return;
    const keptKey = await io.store.getStored();
    if (keptKey === undefined || keptKey === env) return;
    const meta = await io.store.login(keptKey);
    if (meta !== undefined) {
      io.err(`${translator(io.env)("login.t.env.note", { n: safeText(meta.name, true) })}\n`);
    }
  } catch {
    // an unreadable store only loses the note
  }
}

/** The message for a 401 on the key of this machine's own login: the machine was disconnected. */
export async function revokedMessage(io: Io): Promise<string | undefined> {
  if (explicitEnvKey(io.env) !== undefined) return undefined;
  try {
    const keptKey = await io.store.getStored();
    const meta = keptKey === undefined ? undefined : await io.store.login(keptKey);
    if (keptKey === undefined || meta === undefined) return undefined;
    const t = translator(io.env);
    return `${t("login.t.revoked", { n: safeText(meta.name, true), p: `${keptKey.slice(0, 12)}…` })}\n${t("login.t.reconnect")}`;
  } catch {
    return undefined;
  }
}
