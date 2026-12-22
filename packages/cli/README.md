<p align="center">
  <a href="https://mailmoth.dev"><img src="https://mailmoth.dev/assets/mark.png" alt="Mailmoth" width="96"></a>
</p>

<h1 align="center">Mailmoth</h1>

<p align="center">Free disposable inboxes for tests and AI agents: create, wait for and read mail from your code, the CLI or MCP.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@mussitech/mailmoth"><img src="https://img.shields.io/npm/v/@mussitech/mailmoth" alt="npm version"></a>
  <a href="https://github.com/mussitech/mailmoth/blob/main/LICENSE"><img src="https://img.shields.io/npm/l/@mussitech/mailmoth" alt="MIT license"></a>
</p>

## What is Mailmoth

Reserve `slug@mailmoth.dev` and every `slug+tag@mailmoth.dev` (any tag, unlimited) is yours too. Mail to an address that nobody owns is rejected at SMTP time. Use it to test signup, OTP and password-reset flows without a real mailbox.

- Built for testing apps you own or are authorized to test, not for signing up on real services or accounts you need to keep.
- Isolated: only your account sees your mail.
- Messages are deleted 24 hours after they arrive.
- Attachments are never stored (name and size only).
- OTP codes and action links are extracted for you.

## Quick start

1. Create an account at [mailmoth.dev](https://mailmoth.dev).
2. Connect this machine. The CLI opens your browser, shows a code, and you approve only if the code on the page is the same. The key is made on your machine and stored in the macOS Keychain or the Linux Secret Service (else a 0600 file); the server only keeps its hash:

```sh
npm install -g @mussitech/mailmoth@latest
mailmoth login
```

Or without a global install: `npx -y @mussitech/mailmoth@latest login` (prefix any command below the same way). To update, run the same install command again. With nvm or another Node version manager, a global install belongs to the Node version that ran it: install again after you switch versions.

`login` needs a real terminal and a person to approve it: it stops at once in a non-interactive shell (an AI agent's, CI), so run it yourself. A machine keeps one key; running `login` again asks before replacing it. A key you made by hand and stored with `set-secret` stays valid on the server until you revoke it in Settings.

No person at the machine (CI, a server, a container)? Create a manual key in Settings and set `MAILMOTH_API_KEY` instead. `set-secret` stores a key you made by hand.

Testing and CI: the OS keychain is used only when `HOME` is the OS user's own home. A temp `HOME` (tests, CI, containers) keeps its key in a 0600 file under its own config dir and never touches the keychain, so it has its own separate key, not the one on the real home. A custom `XDG_CONFIG_HOME` with the real `HOME` still uses the keychain. Set `MAILMOTH_SECRET_STORE=file` or `MAILMOTH_SECRET_STORE=keychain` (any case) to choose explicitly; any other value is an error.

3. Wait for the mail your test triggers:

```sh
mailmoth wait --address you+run-1@mailmoth.dev --otp
```

Requires Node 24 or newer. macOS and Linux (including WSL) are supported; native Windows is not validated yet, so use WSL there.

## AI clients

**Claude Code plugin**

```
/plugin marketplace add mussitech/mailmoth
/plugin install mailmoth@mailmoth
```

**Codex and Antigravity** (registers the local stdio bridge; the key is never written to the client config):

```sh
npx -y @mussitech/mailmoth@latest install codex
npx -y @mussitech/mailmoth@latest install antigravity
```

**Remote MCP** (any client with HTTP MCP): `https://mailmoth.dev/mcp` with `Authorization: Bearer <your key>`.

## CLI

| Command                                                                                             | What it does                                                                                                               |
| --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `mailmoth login`                                                                                    | Connect this machine: approve in the browser, the key is stored here. Needs a terminal; in CI use `MAILMOTH_API_KEY`.      |
| `mailmoth logout`                                                                                   | Revoke this machine's login on the server, then remove the stored key. Says so when the server is unreachable.             |
| `mailmoth whoami`                                                                                   | Which key is in use (environment, login or `set-secret`), its name and prefix. Never the key.                              |
| `mailmoth set-secret`                                                                               | Store an API key you made by hand (macOS Keychain or Linux Secret Service, else a 0600 file).                              |
| `mailmoth install <claude\|codex\|antigravity>`                                                     | Register the stdio MCP bridge in that client.                                                                              |
| `mailmoth address new [--slug s]`                                                                   | A fresh `slug+run-xxxx@mailmoth.dev`. Nothing is written.                                                                  |
| `mailmoth wait --address a [--timeout s] [--after seq] [--otp] [--json]`                            | Wait for the next mail. Exit 0 found, 2 timeout, 1 error. `--otp` prints only the code.                                    |
| `mailmoth expect -a a [filters] [--none] [--timeout s] [--after seq] [--prior-unverified] [--json]` | Wait for a mail that matches; prints the code (or link). Exit 0 match, 2 no match, 1 error, 3 could not verify. See below. |
| `mailmoth messages list [--address a] [--limit n] [--json]`                                         | Newest first.                                                                                                              |
| `mailmoth messages get <id> [--json]`                                                               | One message with text, codes and links.                                                                                    |
| `mailmoth mcp`                                                                                      | Stdio MCP bridge to `mailmoth.dev/mcp`.                                                                                    |

`expect` filters (all must hold; the server matches terms, no regex there): `--from <addr|text>`, `--from-domain d`, `--subject-all a,b`, `--subject-none x`, `--otp`, `--otp-length n`, `--link-kind verify|reset|magic`, `--link-host h`, `--clean`, `--body-all a,b`. `--none` passes when nothing matches by the timeout. `--body-re` reads the text the server's own body rules judge (`GET /api/messages/:id?view=filter`: lowercase, collapsed spaces, 64 KB), so local and server verdicts agree. Changed: body rules, server and local, now also see the HTML text when a text part exists (a stub text part no longer hides the HTML). `--subject-re` and `--body-re` run only on your machine, never sent to the server: a mail that misses is skipped by cursor and the wait goes on. A catastrophic regex of your own can hang your own process (inputs are capped at 1000 subject characters and 64 KB of body). A regex that cannot be judged (mail without text, text over the 64 KB cap, text the server says it cut, read failed) is never a miss: a transient read is retried, then `expect` steps past the mail and says so on stderr; `--none` exits 3 and never passes on it.

Exit codes: `0` a match (`expect`) or nothing matched, verified (`--none`); `2` no match by the timeout (`expect`, as `wait`) or a forbidden mail matched (`--none`); `1` usage error or error; `3` could not verify, in both modes: a mail was not examined (unreadable, skipped by the server, re-wait limit, out of time near the end). Every skipped mail is named on stderr (with its `seq`, to resume with `--after` and `--prior-unverified`) and listed under `skipped` in `--json`, which also always has `verdict` (`pass`: the expectation held, `fail`: it verifiably did not, `unverified`: a mail was not examined, `error`: the call failed; the one field the exit code comes from: 0, 2, 3, 1) and `cursor` (null when unknown) and `priorNeeded` (true when a mail was not examined, here or earlier). After exit 3 resume with the printed `--after`; add `--prior-unverified` when it says so, so a later timeout or `--none` pass stays exit 3 (a match is still a pass). On an error the cursor is the last fully judged mail, so `--after <cursor>` re-examines the one that failed. In the SDK check `result.verdict`, not `reason === "timeout"`. `seen` is what the last server answer saw (at most 5). Every request carries `after`: without `--after` the account cursor is read first, so a retry after a dropped connection still finds the mail.

The key is read from `MAILMOTH_API_KEY`, else the key stored by `login` or `set-secret` (macOS Keychain or Linux Secret Service, else the credentials file). When `MAILMOTH_API_KEY` overrides a login on this machine, commands print one note on stderr (never with `--json` or `mcp`); `whoami` shows both, and asks the server for the key's name, access and masked account when it can. After an approval the CLI prints the masked account that approved it: if it is not yours, run `mailmoth logout`. `login` keeps polling through short outages; if it ends without an answer it says the login may have been approved, so check Settings > Devices and keys. `logout` removes the local key only after the server confirms the revocation. Messages of `login`, `logout` and `whoami` follow `LC_ALL`, `LC_MESSAGES` or `LANG` (English and Brazilian Portuguese; English when unknown). A revoked login fails with "This machine was disconnected"; other devices and keys keep working.

## JavaScript / TypeScript

The same package is a typed library for Playwright, Vitest and Jest. No dependencies, ESM, Node 24+.

```ts
import { Mailmoth, MailmothError } from "@mussitech/mailmoth";

const mm = new Mailmoth(); // apiKey: MAILMOTH_API_KEY, else the key from `login` or `set-secret`
const to = mm.address("you", `run-${Date.now()}`); // you+run-...@mailmoth.dev

// ... trigger the signup in your app with `to` ...

const msg = await mm.waitForMessage({ to, timeoutMs: 30_000, after: "0" });
console.log(msg.otp, msg.links[0]);
```

Playwright:

```ts
import { expect, test } from "@playwright/test";
import { Mailmoth } from "@mussitech/mailmoth";

test("signup sends a code", async ({ page }) => {
  const mm = new Mailmoth();
  const to = mm.address("you", `pw-${Date.now()}`);
  await page.goto("/signup");
  await page.getByLabel("Email").fill(to);
  await page.getByRole("button", { name: "Sign up" }).click();
  const { otp } = await mm.waitForMessage({ to, after: "0" });
  await page.getByLabel("Code").fill(otp ?? "");
  await expect(page.getByText("Welcome")).toBeVisible();
});
```

```ts
new Mailmoth({ apiKey?: string, baseUrl?: string }); // baseUrl default https://mailmoth.dev; a custom baseUrl requires apiKey or MAILMOTH_API_KEY

mm.address(slug: string, tag?: string): string;
mm.waitForMessage(o: { to: string; timeoutMs?: number; after?: string; signal?: AbortSignal }): Promise<Message>; // default 60000 ms
mm.listMessages(o?: { slug?: string; to?: string; limit?: number; signal?: AbortSignal }): Promise<Message[]>;     // newest first, 1..50
mm.getMessage(id: string, o?: { signal?: AbortSignal }): Promise<Message>;

interface Message {
  id: string; to: string; from: string; subject: string;
  receivedAt: string;  // ISO 8601
  text?: string;       // plain text (not in listMessages)
  otp?: string;        // first extracted code
  links: string[];     // action links: verify, reset, magic (empty in listMessages)
  linkChecks: { url: string; verdict: "flagged" | "clean" | "unchecked"; notes: string[] }[];
                       // the same links with the server's verdict: open one only when "clean"
  cursor: string;      // pass as `after` to wait for newer mail
}

// Wait for a verdict: structured filter (server) plus optional local regex. A miss is a result (ok: false), not a throw.
mm.inbox(to).expect(filter?: { match?: ExpectMatch; any_of?: { match: ExpectMatch }[] },
  o?: { timeoutMs?: number; after?: string; none?: boolean; prior?: "unverified"; subjectRegex?: RegExp; bodyRegex?: RegExp; signal?: AbortSignal }):
  Promise<({ ok: true } | { ok: false; reason: "timeout" | "no_match" | "matched" | "limit" | "unreadable" }) &
          { verdict: "pass" | "fail" | "unverified"; message?: Message; otp?: string; link?: ExpectLink; cursor?: string; priorNeeded: boolean; seen: SeenMail[]; skipped: SeenMail[] }>;

class MailmothError extends Error { status?: number; code?: string; cursor?: string; skipped?: SeenMail[]; priorNeeded?: boolean } // on a failed expect, to resume: `after: err.cursor` plus `prior: "unverified"` when priorNeeded
```

- `waitForMessage` without `after` only sees mail that arrives after the call; `after: "0"` also returns mail already there.
- `timeoutMs` is a ceiling for the whole call. No mail in time throws `MailmothError` with `code: "timeout"`; an aborted `signal` is `code: "aborted"`; a bad key is `status: 401`.
- A stored key is only sent to `https://mailmoth.dev`: with a custom `baseUrl` pass `apiKey` or set `MAILMOTH_API_KEY` (else `code: "explicit_key_required"`; no key at all is `"no_api_key"`).
- A `429` honors the server's `Retry-After`; network errors and 5xx are retried with backoff.

## Playwright plugin

`@mussitech/mailmoth/playwright` gives your Playwright tests an `inbox` fixture: a fresh `you+<tag>@mailmoth.dev` address per test (the tag is unique per test and per worker, so parallel runs never collide). It needs `@playwright/test` `>=1.50.0 <2` (an optional peer: CLI users download nothing extra) and a slug you reserved on mailmoth.dev: set it in `MAILMOTH_SLUG` (or `test.use({ mailmoth: { slug: "..." } })`). The key is read as for the library: `MAILMOTH_API_KEY`, else the key from `mailmoth login`.

```ts
import { expect, test } from "@mussitech/mailmoth/playwright";

test("signup sends a code, then a link", async ({ page, inbox }) => {
  await page.goto("/signup");
  await page.getByLabel("Email").fill(inbox.address);
  await page.getByRole("button", { name: "Sign up" }).click();

  await page.getByLabel("Code").fill(await inbox.otp());
  await inbox.followLink(page, "verify"); // opens the link in this test's page
  await expect(page.getByText("Welcome")).toBeVisible();
});
```

```ts
inbox.address: string;  inbox.tag: string;                           // you+pw-w0-1a2b3c4d5e@mailmoth.dev
inbox.otp(o?: WaitOptions): Promise<string>;                          // waits for a mail with a code
inbox.link(kind: "verify" | "reset" | "magic", o?: WaitOptions): Promise<string>; // refuses a flagged link
inbox.followLink<R>(page: { goto(url: string): Promise<R> }, kind, o?: WaitOptions): Promise<R>; // page.goto(link): the browser opens it, never the server
inbox.expect(filter?: ExpectFilter, o?: ExpectOptions): Promise<ExpectResult>;    // the SDK's expect: a miss is a result
// WaitOptions: { timeoutMs?, signal?, subjectRegex?, bodyRegex?, filter?: ExpectFilter }
// test.use({ mailmoth: { slug?, apiKey?, baseUrl?, timeoutMs? } })   // timeoutMs default 20000, cut to what the test timeout leaves
```

Mail already received counts. Each kind of wait keeps its own position (`otp()`, `link(kind)` per kind, `expect()`): a repeat of the same kind waits for the next mail, while one mail that holds both a code and a link still serves `otp()` and `link(kind)`. A wait that finds nothing throws an error naming the address, the filter and the time it waited; a missing or rejected key says to run `mailmoth login` or set `MAILMOTH_API_KEY`, and a slug you do not own is named. The key and the slug are checked once per worker, before the app flow. `inbox` never launches a browser; only the `page` you pass to `followLink` does. A different `test.use({ mailmoth })` in another file restarts the workers.

## Limits

Free tier, managed by the service: 5 slugs per account by default (unused for 30 days expires; a released slug is locked for 6 months), 200 messages per day and 50 messages per inbox by default, and rate limits on the API and MCP (`429` with `Retry-After`).

## Security and privacy

- The key is stored only in the macOS Keychain, the Linux Secret Service or a 0600 file, never in a client config; the server keeps only its SHA-256 hash.
- Email HTML renders in a sandboxed iframe on a separate origin; remote images are blocked until you load them through a proxy.
- Links in mail are checked against URL reputation lists and flagged.

## Links

- [Docs](https://mailmoth.dev/en/docs)
- [Issues](https://github.com/mussitech/mailmoth/issues)
<!-- sponsor hidden until the GitHub Sponsors account is fixed (2026-12-20): - [Sponsor](https://github.com/sponsors/mussitech) -->
- License: MIT
