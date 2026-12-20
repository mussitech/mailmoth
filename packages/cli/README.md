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

<p align="center">
  <img src="https://raw.githubusercontent.com/mussitech/mailmoth/main/assets/usecase.gif" alt="Animation: in Claude Code, a prompt asks to test the login flow. Claude creates a fresh Mailmoth address, Playwright submits the form, Mailmoth returns the extracted 6-digit code, and the login passes." width="800">
</p>

## Quick start

1. Create an account and an API key at [mailmoth.dev](https://mailmoth.dev).
2. Store the key (hidden prompt, or piped on stdin):

```sh
npx -y @mussitech/mailmoth@0 set-secret
```

3. Wait for the mail your test triggers:

```sh
npx -y @mussitech/mailmoth@0 wait --address you+run-1@mailmoth.dev --otp
```

Requires Node 24 or newer.

## AI clients

**Claude Code plugin**

```
/plugin marketplace add mussitech/mailmoth
/plugin install mailmoth@mailmoth
```

**Codex and Antigravity** (registers the local stdio bridge; the key is never written to the client config):

```sh
npx -y @mussitech/mailmoth@0 install codex
npx -y @mussitech/mailmoth@0 install antigravity
```

**Remote MCP** (any client with HTTP MCP): `https://mailmoth.dev/mcp` with `Authorization: Bearer <your key>`.

## CLI

| Command                                                                  | What it does                                                                            |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| `mailmoth set-secret`                                                    | Store the API key (OS keychain, else a 0600 file).                                      |
| `mailmoth install <claude\|codex\|antigravity>`                          | Register the stdio MCP bridge in that client.                                           |
| `mailmoth address new [--slug s]`                                        | A fresh `slug+run-xxxx@mailmoth.dev`. Nothing is written.                               |
| `mailmoth wait --address a [--timeout s] [--after seq] [--otp] [--json]` | Wait for the next mail. Exit 0 found, 2 timeout, 1 error. `--otp` prints only the code. |
| `mailmoth messages list [--address a] [--limit n] [--json]`              | Newest first.                                                                           |
| `mailmoth messages get <id> [--json]`                                    | One message with text, codes and links.                                                 |
| `mailmoth mcp`                                                           | Stdio MCP bridge to `mailmoth.dev/mcp`.                                                 |

The key is read from `MAILMOTH_API_KEY`, else the OS keychain, else the credentials file.

## JavaScript / TypeScript

The same package is a typed library for Playwright, Vitest and Jest. No dependencies, ESM, Node 24+.

```ts
import { Mailmoth, MailmothError } from "@mussitech/mailmoth";

const mm = new Mailmoth(); // apiKey: MAILMOTH_API_KEY, else the key from `set-secret`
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

class MailmothError extends Error { status?: number; code?: string }
```

- `waitForMessage` without `after` only sees mail that arrives after the call; `after: "0"` also returns mail already there.
- `timeoutMs` is a ceiling for the whole call. No mail in time throws `MailmothError` with `code: "timeout"`; an aborted `signal` is `code: "aborted"`; a bad key is `status: 401`.
- A stored key is only sent to `https://mailmoth.dev`: with a custom `baseUrl` pass `apiKey` or set `MAILMOTH_API_KEY` (else `code: "explicit_key_required"`; no key at all is `"no_api_key"`).
- A `429` honors the server's `Retry-After`; network errors and 5xx are retried with backoff.

## Limits

Free tier, managed by the service: 5 slugs per account by default (unused for 30 days expires; a released slug is locked for 6 months), 200 messages per day and 50 messages per inbox by default, and rate limits on the API and MCP (`429` with `Retry-After`).

## Security and privacy

- The key is stored only in your OS keychain or a 0600 file, never in a client config; the server keeps only its SHA-256 hash.
- Email HTML renders in a sandboxed iframe on a separate origin; remote images are blocked until you load them through a proxy.
- Links in mail are checked against URL reputation lists and flagged.

## Links

- [Docs](https://mailmoth.dev/en/docs)
- [Issues](https://github.com/mussitech/mailmoth/issues)
<!-- sponsor hidden until the GitHub Sponsors account is fixed (2026-12-20): - [Sponsor](https://github.com/sponsors/mussitech) -->
- License: MIT
