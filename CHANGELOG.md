# Changelog

## 0.2.2

- CLI and library: every message now carries `linkChecks`, the server's per-link verdict (`flagged`, `clean` or `unchecked`) with notes, next to `links`. Open a link only when it is `clean`.
- Claude Code plugin: the testing skill says when to request a new code (resend) and when to wait, instead of retrying blindly.
- README: states the 5-slugs-per-account default and the intended use (apps you own or are authorized to test), and shows the Claude Code flow as an animation.
