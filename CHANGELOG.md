# Changelog

## 0.5.0 (2026-12-21)

- New Playwright plugin, `@mussitech/mailmoth/playwright`: an `inbox` test fixture with a fresh address per test (unique per test and worker), `otp()`, `link()`, `followLink()` and `expect()`. `@playwright/test` `>=1.50.0 <2` is an optional peer dependency; the CLI and the library need nothing extra. Free tier, no server change.

## 0.4.1 (2026-12-21)

- Listed in the official MCP Registry as `io.github.mussitech/mailmoth` (remote `https://mailmoth.dev/mcp` and the npm package). The package carries `mcpName` for it.
- CLI: `--otp-length` now stops at 32, the number the server accepts, with a clear error and no request (it allowed up to 64 before).
- CLI: `--help` now says where the key is kept: macOS Keychain, Linux Secret Service, else a 0600 file; native Windows is not validated (use WSL). In English and Brazilian Portuguese (`LANG`).

## 0.4.0 (2026-12-21)

- Accounts can now have up to 10 keys (devices and manual keys together), up from 3. New accounts in their probation window keep the lower cap.
- CLI: new `mailmoth login`. The CLI makes the key on your machine, shows a code, opens your browser and stores the key only after you approve in the browser; the server keeps only its SHA-256 hash. Handles refusal, expiry, no browser (page and code are printed), Ctrl-C and a lost connection. Needs a terminal: in CI or without a TTY it fails at once and points to `MAILMOTH_API_KEY`. When this machine is already connected it asks before replacing the key.
- CLI: new `mailmoth logout` (revokes this machine's key on the server, then removes the stored one; if the server cannot be reached or the key is a manual one, it says so and keeps the key) and `mailmoth whoami` (source, name and prefix of the key in use, never the key).
- CLI: key order is unchanged (`MAILMOTH_API_KEY`, then the stored key, `apiKey` in the library first). When `MAILMOTH_API_KEY` overrides a login, commands print one note on stderr (not with `--json` or `mcp`). A revoked login fails with "This machine was disconnected". Messages follow `LANG` (English or Brazilian Portuguese).
- CLI and library: with no key, the error suggests `mailmoth login` first and `MAILMOTH_API_KEY` for CI.
- CLI: `login` waits out network errors, 5xx and rate limits until the code expires and prints the masked account that approved; `mcp` tells a revoked machine to run `mailmoth login`; `logout` double-checks a 401 before deleting the local key.
- Claude Code plugin: the testing skill sets up with `mailmoth login`.

## 0.3.0

- CLI and library: new `mailmoth expect` command and `inbox.expect()`. Describe the mail you need (sender, subject, code, link kind, clean links, body terms or regex) and get a verdict: `pass`, `fail` or `unverified`. Exit codes: 0 match, 2 no match, 1 error, 3 could not verify. `--none` asserts that no mail arrives.
- CLI and library: the server decides the verdict. After exit 3 resume with the printed `--after` cursor, and add `--prior-unverified` (SDK: `prior: "unverified"`) when `priorNeeded` is true, so a later timeout or `--none` pass stays unverified. `--json` always carries `verdict`, `cursor`, `priorNeeded` and `skipped`.
- CLI and library: a local `--body-re` / `bodyRegex` miss is certain only when the server says the text was not cut (`textTruncated`, with `textSource`, on message detail); a cut text is unverified, never a miss.
- CLI and library: `wait` reads the account cursor first, so a retry after a dropped connection still finds the mail.
- Claude Code plugin: the testing skill now uses `expect_message` by default and explains how to read the verdict, chain cursors and avoid unclean links.

## 0.2.2

- CLI and library: every message now carries `linkChecks`, the server's per-link verdict (`flagged`, `clean` or `unchecked`) with notes, next to `links`. Open a link only when it is `clean`.
- Claude Code plugin: the testing skill says when to request a new code (resend) and when to wait, instead of retrying blindly.
- README: states the 5-slugs-per-account default and the intended use (apps you own or are authorized to test).
