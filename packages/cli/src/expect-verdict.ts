/**
 * The single answer to "did the expectation hold?", the same in both modes: `pass` (it held: a mail matched, or
 * with `none` nothing matched, verified), `fail` (it did not, verified: the timeout passed with every mail
 * examined, or with `none` a forbidden mail matched) or `unverified` (some mail was not examined: never read it as
 * either). Check this, not `reason === "timeout"`: a timeout after a skipped mail is `unverified`.
 */
export type ExpectVerdict = "pass" | "fail" | "unverified";

export interface ExpectAnswer {
  /** expect_none mode. */
  none: boolean;
  ok: boolean;
  /** With `ok: false`: timeout, no_match, matched, limit or unreadable. */
  reason?: string | undefined;
  /** How many mails the call stepped past without examining them. */
  skipped: number;
  /** An earlier answer of the same chain was `unverified`: a fail (or a none pass) can no longer be claimed. */
  prior?: boolean | undefined;
}

/**
 * The one rule (pure, no imports: the public CLI/SDK and the API server both use this exact function).
 * expect: ok -> pass; timeout with no skips -> fail; anything else not ok (skips, no_match, limit, unreadable) -> unverified.
 * expect_none: ok without skips -> pass; ok with skips -> unverified; matched -> fail; the rest as expect.
 * `prior`: a verdict that rests on ABSENCE (a timeout fail, an expect_none pass) becomes unverified, because the earlier
 * unexamined mail could have been the match. A verdict that rests on a mail actually seen (an expect pass, an
 * expect_none `matched` fail) stays: that mail is proof by itself.
 */
export function expectVerdict(a: ExpectAnswer): ExpectVerdict {
  let v: ExpectVerdict;
  if (a.ok) v = a.none && a.skipped > 0 ? "unverified" : "pass";
  else if (a.reason === "matched") v = "fail";
  else v = a.reason === "timeout" && a.skipped === 0 ? "fail" : "unverified";
  const absence = (v === "fail" && a.reason !== "matched") || (v === "pass" && a.none);
  if (a.prior === true && absence) return "unverified";
  return v;
}
