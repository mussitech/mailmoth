export type Row = Record<string, unknown>;

/**
 * The short code of a failed connection (ECONNRESET, UND_ERR_SOCKET, timeout...) from an error and its causes.
 * Only the code, never the message: that can name the URL or a header.
 */
export function connectionCode(error: unknown): string {
  let cur: unknown = error;
  for (let depth = 0; depth < 4 && typeof cur === "object" && cur !== null; depth++) {
    if ("code" in cur && typeof cur.code === "string" && /^[A-Z][A-Z0-9_]{1,39}$/.test(cur.code)) {
      return cur.code;
    }
    if ("name" in cur && cur.name === "TimeoutError") return "timeout";
    cur = "cause" in cur ? cur.cause : undefined;
  }
  return "unknown";
}

export function isRow(v: unknown): v is Row {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function str(r: Row, k: string): string | undefined {
  const v = r[k];
  return typeof v === "string" ? v : undefined;
}

export function int(r: Row, k: string): number | undefined {
  const v = r[k];
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
}

/** The server's verdict for a link; only "clean" is proof. Anything else (or missing) is "unchecked". */
export type LinkVerdict = "flagged" | "clean" | "unchecked";

export function verdictOf(v: unknown): LinkVerdict {
  return v === "flagged" || v === "clean" ? v : "unchecked";
}

export function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/**
 * Email-derived text is attacker-controlled: drop terminal control characters (ESC sequences, C1,
 * bidi overrides) before it reaches a terminal. Keeps newline and tab unless `oneLine`.
 */
export function safeText(s: string, oneLine = false): string {
  let out = "";
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    if (c === 0x0a || c === 0x09) {
      out += oneLine ? " " : ch;
    } else if (
      c < 0x20 ||
      (c >= 0x7f && c <= 0x9f) ||
      (c >= 0x202a && c <= 0x202e) ||
      c === 0x200e ||
      c === 0x200f ||
      c === 0x061c ||
      c === 0x2028 ||
      c === 0x2029 ||
      (c >= 0x2066 && c <= 0x2069)
    ) {
      // dropped
    } else {
      out += ch;
    }
  }
  return out;
}

/** Reads a response/stream body as text, at most `max` bytes: null when longer (the rest is never buffered). */
export async function readCapped(
  body: ReadableStream<Uint8Array> | null,
  max: number,
): Promise<string | null> {
  if (body === null) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(await new Blob(chunks).arrayBuffer());
}

/** A message id as the API issues it; checked before one is put in a URL path. */
export function isMessageId(id: string): boolean {
  return /^[0-9a-f-]{8,64}$/i.test(id);
}
