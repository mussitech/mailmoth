import { MCP_PROTOCOL } from "./config.ts";
import { connectionCode, isRow, type Row, readCapped } from "./util.ts";

/** Same cap as the server's own request limit (8 KB): a longer line can never be a valid call. */
export const MAX_REQUEST_BYTES = 8 * 1024;
/** Tool results are capped near 8000 chars per field; 256 KB bounds anything else a bad origin could send. */
export const MAX_REPLY_BYTES = 256 * 1024;
const MAX_IN_FLIGHT = 4;
const UPSTREAM_TIMEOUT_MS = 75_000;

export interface BridgeDeps {
  mcpUrl: string;
  key: string;
  fetch: typeof fetch;
  write: (line: string) => void;
  /** What to tell the caller on a 401 (e.g. "this machine was disconnected"); the generic text when absent. */
  unauthorized?: () => Promise<string | undefined>;
}

type Id = string | number | null;

function rpcError(id: Id, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
}

function idOf(msg: Row): Id {
  const id = msg.id;
  return typeof id === "string" || typeof id === "number" ? id : null;
}

/** Forwards one JSON-RPC line to the remote MCP. A call with an id always gets exactly one answer. */
export async function forward(line: string, d: BridgeDeps): Promise<void> {
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    d.write(rpcError(null, -32700, "Parse error."));
    return;
  }
  if (!isRow(msg)) {
    d.write(rpcError(null, -32600, "Send one JSON-RPC object per line (no batches)."));
    return;
  }
  const id = idOf(msg);
  const wantsReply = "id" in msg && typeof msg.method === "string";
  const fail = (code: number, text: string) => {
    if (wantsReply) d.write(rpcError(id, code, text));
  };
  try {
    const res = await d.fetch(d.mcpUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${d.key}`,
        "content-type": "application/json",
        accept: "application/json",
        "mcp-protocol-version": MCP_PROTOCOL,
      },
      body: line,
      redirect: "error",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (res.status === 202) {
      await res.body?.cancel();
      return;
    }
    const text = await readCapped(res.body, MAX_REPLY_BYTES);
    if (text === null) return fail(-32000, "The Mailmoth answer is too large.");
    if (res.status === 401) {
      const said = await d.unauthorized?.();
      return fail(-32000, said ?? "Mailmoth rejected the API key (invalid or revoked).");
    }
    if (res.status === 429) {
      return fail(
        -32000,
        `Mailmoth rate limit; retry in ${res.headers.get("retry-after") ?? "60"} s.`,
      );
    }
    let reply: unknown;
    try {
      reply = JSON.parse(text);
    } catch {
      return fail(-32000, `Unexpected Mailmoth answer (HTTP ${res.status}).`);
    }
    if (!isRow(reply) || reply.jsonrpc !== "2.0") {
      return fail(-32000, `Unexpected Mailmoth answer (HTTP ${res.status}).`);
    }
    d.write(JSON.stringify(reply));
  } catch (error) {
    // Only the short connection code is passed on (the message could name the URL or headers).
    fail(-32000, `Could not reach Mailmoth (${connectionCode(error)}).`);
  }
}

/**
 * Newline-delimited JSON-RPC on stdio. A line over MAX_REQUEST_BYTES is dropped as it streams (never
 * buffered whole) and answered with one error; at most MAX_IN_FLIGHT calls run at once and the input is
 * not read while they are all busy (back pressure), so memory stays bounded.
 */
export async function runBridge(input: AsyncIterable<Uint8Array>, d: BridgeDeps): Promise<void> {
  const decoder = new TextDecoder();
  const inFlight = new Set<Promise<void>>();
  let buf = "";
  let bufBytes = 0;
  let overflow = false;

  const dispatch = async (line: string) => {
    if (line.trim() === "") return;
    while (inFlight.size >= MAX_IN_FLIGHT) await Promise.race(inFlight);
    const p: Promise<void> = forward(line, d).finally(() => inFlight.delete(p));
    inFlight.add(p);
  };

  for await (const chunk of input) {
    for (const ch of decoder.decode(chunk, { stream: true })) {
      if (ch === "\n") {
        if (overflow) d.write(rpcError(null, -32600, "Request too large."));
        else await dispatch(buf);
        buf = "";
        bufBytes = 0;
        overflow = false;
        continue;
      }
      if (overflow) continue;
      bufBytes += ch.length > 1 ? 4 : ch.charCodeAt(0) < 0x80 ? 1 : 3;
      if (bufBytes > MAX_REQUEST_BYTES) {
        overflow = true;
        buf = "";
      } else {
        buf += ch;
      }
    }
  }
  if (overflow) d.write(rpcError(null, -32600, "Request too large."));
  else await dispatch(buf);
  await Promise.all(inFlight);
}
