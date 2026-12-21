# Changelog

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
