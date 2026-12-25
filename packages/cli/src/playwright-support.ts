import { randomBytes } from "node:crypto";
import { KEY_ENV } from "./config.ts";
import {
  type ExpectFilter,
  type ExpectMatch,
  type ExpectOptions,
  type ExpectResult,
  type Mailmoth,
  MailmothError,
} from "./sdk.ts";

/** The `@playwright/test` versions this plugin supports. Mirrors `peerDependencies` (a test keeps them equal). */
export const PLAYWRIGHT_RANGE = ">=1.50.0 <2";
const MIN_MINOR = 50;

/** Default ceiling for one mail wait; the fixture also cuts it to what the test's own timeout leaves. */
export const DEFAULT_WAIT_MS = 20_000;

export type LinkKind = "verify" | "reset" | "magic";

/** Options of the `inbox` fixture, set with `test.use({ mailmoth: { ... } })`. */
export interface MailmothFixtureOptions {
  /** The slug you reserved on mailmoth.dev. Default: the MAILMOTH_SLUG environment variable. */
  slug?: string;
  /** Default: MAILMOTH_API_KEY, else the key stored by `mailmoth login`. */
  apiKey?: string;
  /** Default: https://mailmoth.dev. A custom URL needs `apiKey` or MAILMOTH_API_KEY. */
  baseUrl?: string;
  /** Ceiling for each mail wait, default 20 000 ms. */
  timeoutMs?: number;
}

/** Options of the wait helpers. */
export type WaitOptions = Pick<
  ExpectOptions,
  "timeoutMs" | "signal" | "subjectRegex" | "bodyRegex"
> & {
  /** Extra conditions (sender, subject, ...) the mail must also meet. */
  filter?: ExpectFilter;
};

/** Where a test's own page goes: Playwright's `Page` fits (`page.goto`). */
export interface Navigable<R> {
  goto(url: string): Promise<R>;
}

/** What the `inbox` fixture gives a test. */
export interface TestInbox {
  /** `slug+tag@mailmoth.dev`: unique to this test. */
  readonly address: string;
  /** The `tag` part: `pw-w<worker>-<random>`. */
  readonly tag: string;
  /**
   * The SDK's `inbox.expect` on this address. Mail already received counts, and a later call starts after the
   * mail an earlier `expect` matched (pass `after: "0"` to start over). The timeout defaults to the fixture's.
   * A miss is a result (`ok: false`), not a throw.
   */
  expect(filter?: ExpectFilter, opts?: ExpectOptions): Promise<ExpectResult>;
  /** Waits for a mail with a verification code and returns the code. Throws, saying what it waited for. */
  otp(opts?: WaitOptions): Promise<string>;
  /** Waits for a mail with an action link of this kind and returns its URL. Throws on a flagged link. */
  link(kind: LinkKind, opts?: WaitOptions): Promise<string>;
  /**
   * Waits for the link, then opens it in `page` (the browser fetches it, never the server). The page is an
   * argument so API-only tests never launch a browser.
   */
  followLink<R>(page: Navigable<R>, kind: LinkKind, opts?: WaitOptions): Promise<R>;
}

export interface InboxDeps {
  client: Mailmoth;
  address: string;
  tag: string;
  timeoutMs: number;
  /** Milliseconds the test may still run (its Playwright timeout minus a margin); undefined = no limit. */
  remainingMs?: () => number | undefined;
}

/** A tag unique per test (random) and tied to its worker, so parallel workers can never collide. */
export function newTag(workerIndex: number, random: (n: number) => Buffer = randomBytes): string {
  return `pw-w${workerIndex}-${random(5).toString("hex")}`;
}

export function resolveSlug(
  opts: MailmothFixtureOptions,
  env: Record<string, string | undefined>,
): string {
  const slug = opts.slug ?? env.MAILMOTH_SLUG;
  if (slug === undefined || slug === "") {
    throw new MailmothError(
      'The inbox fixture needs the slug you reserved on mailmoth.dev. Set MAILMOTH_SLUG, or in your test file: test.use({ mailmoth: { slug: "your-slug" } }).',
      { code: "no_slug" },
    );
  }
  return slug;
}

/** Adds the fix to the errors a user can solve themselves; anything else passes through. */
export function explain(err: unknown): unknown {
  if (!(err instanceof MailmothError)) return err;
  if (err.code === "unauthorized" || err.code === "no_api_key") {
    if (err.message.includes("mailmoth login")) return err;
    return new MailmothError(
      `${err.message} Fix: run \`mailmoth login\` on this machine, or set ${KEY_ENV} (CI) to a valid key.`,
      { ...(err.status === undefined ? {} : { status: err.status }), code: err.code, cause: err },
    );
  }
  return err;
}

/** Why a wait ended without a match, with what it waited for and the next step. */
function describeMiss(
  address: string,
  filter: ExpectFilter | undefined,
  opts: WaitOptions,
  used: { ms: number; shortened: boolean },
  result: ExpectResult & { ok: false },
): string {
  const wanted = JSON.stringify(filter ?? {});
  const regexes = [
    opts.subjectRegex === undefined ? "" : ` subjectRegex=${String(opts.subjectRegex)}`,
    opts.bodyRegex === undefined ? "" : ` bodyRegex=${String(opts.bodyRegex)}`,
  ].join("");
  const seen = result.seen
    .slice(0, 3)
    .map((m) => `${m.from.slice(0, 60)}: ${m.subject.slice(0, 60)}`)
    .join("; ");
  const head = `No mail to ${address} matched filter ${wanted}${regexes} within ${used.ms} ms (${result.reason}, verdict ${result.verdict}).`;
  const cut = used.shortened
    ? " The wait was cut to fit the test's own timeout: raise it with test.setTimeout(ms)."
    : "";
  const hint =
    result.reason === "timeout"
      ? " Check that the app sent it to exactly this address. Mailmoth rejects mail at SMTP time, storing nothing, when the address is not reserved by your account or the daily message cap is over, so the app may have sent it. A full inbox drops its oldest messages, and +tag addresses share the slug's cap. To wait longer: test.setTimeout(ms) and test.use({ mailmoth: { timeoutMs } }), or timeoutMs per call."
      : " The mail could not be judged; retry the test.";
  return `${head}${seen === "" ? " No mail was seen." : ` Mail seen but not matching: ${seen}.`}${cut}${hint}`;
}

/** The filter with `extra` ANDed into its `match`. */
function withMatch(filter: ExpectFilter | undefined, extra: ExpectMatch): ExpectFilter {
  return { ...filter, match: { ...filter?.match, ...extra } };
}

export function createTestInbox(deps: InboxDeps): TestInbox {
  const box = deps.client.inbox(deps.address);
  // One cursor per kind of wait: a second otp() or link("verify") gets the NEXT mail, while a mail that carries
  // both a code and a link still serves otp() and link().
  const cursors = new Map<string, string>();
  const ceiling = (requested: number | undefined) => {
    const want = requested ?? deps.timeoutMs;
    const left = deps.remainingMs?.();
    return left === undefined || want <= left
      ? { ms: want, shortened: false }
      : { ms: Math.max(0, left), shortened: true };
  };
  const attempt = async (key: string, filter: ExpectFilter | undefined, opts: ExpectOptions) => {
    const used = ceiling(opts.timeoutMs);
    try {
      const result = await box.expect(filter, {
        after: cursors.get(key) ?? "0",
        ...opts,
        timeoutMs: used.ms,
      });
      if (result.ok && opts.none !== true && result.cursor !== undefined) {
        cursors.set(key, result.cursor);
      }
      return { result, used };
    } catch (err) {
      throw explain(err);
    }
  };
  const need = async (
    key: string,
    filter: ExpectFilter,
    opts: WaitOptions,
  ): Promise<ExpectResult> => {
    const { filter: _own, ...rest } = opts;
    const { result, used } = await attempt(key, filter, rest);
    if (!result.ok) {
      throw new MailmothError(describeMiss(deps.address, filter, opts, used, result), {
        code: result.reason,
      });
    }
    return result;
  };
  const link = async (kind: LinkKind, opts: WaitOptions = {}): Promise<string> => {
    const base = opts.filter;
    const result = await need(
      `link:${kind}`,
      withMatch(base, { link: { ...base?.match?.link, kind } }),
      opts,
    );
    const found = result.link;
    if (found === undefined) {
      throw new MailmothError(`The ${kind} mail to ${deps.address} carried no ${kind} link.`, {
        code: "no_link",
      });
    }
    if (found.verdict === "flagged") {
      throw new MailmothError(
        `The ${kind} link in the mail to ${deps.address} was flagged by Mailmoth's URL reputation check; not opening it.`,
        { code: "link_flagged" },
      );
    }
    let url: URL;
    try {
      url = new URL(found.url);
    } catch {
      throw new MailmothError(`The ${kind} link is not a valid URL.`, { code: "bad_link" });
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new MailmothError(`The ${kind} link is not an http(s) URL.`, { code: "bad_link" });
    }
    return url.href;
  };
  return {
    address: deps.address,
    tag: deps.tag,
    expect: async (filter, opts = {}) => (await attempt("expect", filter, opts)).result,
    otp: async (opts = {}) => {
      const result = await need("otp", withMatch(opts.filter, { otp: { present: true } }), opts);
      const code = result.otp ?? result.message?.otp;
      if (code === undefined) {
        throw new MailmothError(`The mail to ${deps.address} carried no verification code.`, {
          code: "no_otp",
        });
      }
      return code;
    },
    link,
    followLink: async (page, kind, opts) => page.goto(await link(kind, opts)),
  };
}

/**
 * Checks, once per worker, that the key works and the slug is yours, before any app flow runs. A 404 on the
 * slug is the one error that names the slug.
 */
export async function checkAccess(client: Mailmoth, slug: string): Promise<void> {
  try {
    await client.listMessages({ slug, limit: 1 });
  } catch (err) {
    if (err instanceof MailmothError && err.code === "not_found") {
      throw new MailmothError(
        `The slug "${slug}" is not reserved by this account (404). Reserve it on mailmoth.dev, or point MAILMOTH_SLUG / test.use({ mailmoth: { slug } }) at a slug you own. A slug unused for 30 days expires.`,
        { status: 404, code: "slug_not_found", cause: err },
      );
    }
    throw explain(err);
  }
}

/** Why `version` of `@playwright/test` is not supported, or undefined when it is. */
export function peerProblem(version: string | undefined): string | undefined {
  const fix = `Install a supported one: npm i -D @playwright/test@"${PLAYWRIGHT_RANGE}".`;
  if (version === undefined) {
    return `@mussitech/mailmoth/playwright needs @playwright/test ${PLAYWRIGHT_RANGE}, which is not installed. ${fix}`;
  }
  const m = /^(\d+)\.(\d+)\./.exec(version);
  if (m?.[1] === "1" && Number(m[2]) >= MIN_MINOR) return undefined;
  return `@mussitech/mailmoth/playwright needs @playwright/test ${PLAYWRIGHT_RANGE}, found ${version}. ${fix}`;
}
