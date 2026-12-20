import {
  chmod,
  mkdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { isRow, type Row } from "./util.ts";

export type Client = "claude" | "codex" | "antigravity";
export const CLIENTS: readonly Client[] = ["claude", "codex", "antigravity"];

export interface InstallDeps {
  env: Record<string, string | undefined>;
  home: string;
  now: () => number;
  /** Does this path exist? Used only to keep a legacy Antigravity config. */
  exists: (path: string) => Promise<boolean>;
}

export interface InstallResult {
  file: string;
  action: "created" | "updated" | "unchanged";
  backup: string | undefined;
  /** Exactly what was set, with the key reduced to its prefix. */
  lines: string[];
}

const SERVER = "mailmoth";

/** Pure: the JSON config text with `mcpServers.mailmoth` set; every other entry and key is kept. */
export function setJsonServer(text: string | undefined, entry: Row): string {
  let root: Row = {};
  if (text !== undefined && text.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(
        "The config is not plain JSON (comments or a syntax error). Nothing was changed.",
      );
    }
    if (!isRow(parsed)) throw new Error("The config root is not an object. Nothing was changed.");
    root = parsed;
  }
  const existing = root.mcpServers;
  if (existing !== undefined && !isRow(existing)) {
    throw new Error("`mcpServers` in the config is not an object. Nothing was changed.");
  }
  root.mcpServers = { ...(existing ?? {}), [SERVER]: entry };
  return `${JSON.stringify(root, null, 2)}\n`;
}

const SECTION =
  /^\s*\[\s*mcp_servers\s*\.\s*(?:mailmoth|"mailmoth"|'mailmoth')\s*(?:\.[^\]]*)?\]\s*(?:#.*)?$/;
const ANY_TABLE = /^\s*\[/;
const MCP_TABLE = /^\s*\[\s*mcp_servers\s*\]\s*(?:#.*)?$/;
const DOTTED_OR_INLINE = /^\s*mcp_servers\s*[.=]/;
const NAMED_IN_PARENT = /^\s*(?:mailmoth|"mailmoth"|'mailmoth')\s*[.=]/;
const REFUSED =
  "The Codex config declares mcp_servers.mailmoth in a form this tool does not edit (dotted, inline or multi-line). Nothing was changed; edit it by hand.";

/** Per line: true when it is inside (or opens/closes) a multi-line string, so it is never read as TOML structure. */
function multilineMask(lines: string[]): boolean[] {
  let open: string | undefined;
  return lines.map((line) => {
    let inside = open !== undefined;
    for (const delim of ['"""', "'''"]) {
      if (open !== undefined && open !== delim) continue;
      const n = line.split(delim).length - 1;
      if (n % 2 === 1) {
        open = open === undefined ? delim : undefined;
        inside = true;
      }
    }
    return inside;
  });
}

/**
 * Pure: the TOML text with the `[mcp_servers.mailmoth]` table (and its sub-tables) replaced by `block`
 * in place, or appended. Only the plain table form is edited; any other spelling of the same server
 * (dotted keys, inline tables, multi-line strings inside it) is refused, never regex-patched.
 * Everything else is kept byte for byte. Running it twice gives the same text.
 */
export function setTomlServer(text: string | undefined, block: string): string {
  const blockLines = block.replace(/\n$/, "").split("\n");
  if (text === undefined || text.trim() === "") return `${blockLines.join("\n")}\n`;
  const lines = text.split("\n");
  const multi = multilineMask(lines);
  let inMcpTable = false;
  lines.forEach((line, i) => {
    if (multi[i]) return;
    if (ANY_TABLE.test(line)) inMcpTable = MCP_TABLE.test(line);
    else if (DOTTED_OR_INLINE.test(line) || (inMcpTable && NAMED_IN_PARENT.test(line))) {
      throw new Error(REFUSED);
    }
  });
  const out: string[] = [];
  let placed = false;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (multi[i] || !SECTION.test(line)) {
      out.push(line);
      i += 1;
      continue;
    }
    let end = i + 1;
    while (end < lines.length && (multi[end] || !ANY_TABLE.test(lines[end] ?? ""))) end += 1;
    if (multi.slice(i, end).some(Boolean)) throw new Error(REFUSED);
    // keep the blank lines that separate this table from the next one
    let last = end - 1;
    while (last > i && (lines[last] ?? "").trim() === "") last -= 1;
    if (!placed) {
      out.push(...blockLines);
      placed = true;
    }
    out.push(...lines.slice(last + 1, end));
    i = end;
  }
  if (placed) return out.join("\n");
  const body = text.endsWith("\n") ? text : `${text}\n`;
  return `${body}${body.trim() === "" || body.endsWith("\n\n") ? "" : "\n"}${blockLines.join("\n")}\n`;
}

async function readIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return undefined;
    throw err;
  }
}

/** Backup first, then atomic replace keeping the file's own mode (0600 for a new one: it may hold a key). */
async function writeWithBackup(
  path: string,
  prev: string | undefined,
  next: string,
  now: number,
): Promise<{ action: "created" | "updated" | "unchanged"; backup: string | undefined }> {
  if (prev === next) return { action: "unchanged", backup: undefined };
  const target = await realpath(path).catch(() => path);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  let backup: string | undefined;
  let mode = 0o600;
  if (prev !== undefined) {
    mode = (await stat(target)).mode & 0o777;
    backup = `${target}.mailmoth-bak-${new Date(now).toISOString().replace(/[:.]/g, "-")}`;
    await writeFile(backup, prev, { mode: 0o600, flag: "wx" });
  }
  const tmp = `${target}.${process.pid}.mailmoth-tmp`;
  try {
    await writeFile(tmp, next, { mode, flag: "wx" });
    await chmod(tmp, mode);
    await rename(tmp, target);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
  return { action: prev === undefined ? "created" : "updated", backup };
}

/** The stdio bridge: the client starts `mailmoth mcp`, which reads the key from the keychain / 0600 file. */
const BRIDGE = { command: "mailmoth", args: ["mcp"] };

/** Registers the stdio bridge in the client's config. The API key is never written to any client config. */
export async function install(client: Client, d: InstallDeps): Promise<InstallResult> {
  const note =
    "mailmoth = stdio `mailmoth mcp` (the key stays in the keychain or the 0600 credentials file)";
  if (client === "codex") {
    const file = join(d.env.CODEX_HOME ?? join(d.home, ".codex"), "config.toml");
    const block = [
      "[mcp_servers.mailmoth]",
      `command = ${JSON.stringify(BRIDGE.command)}`,
      `args = ${JSON.stringify(BRIDGE.args)}`,
    ].join("\n");
    const prev = await readIfExists(file);
    const r = await writeWithBackup(file, prev, setTomlServer(prev, block), d.now());
    return { file, ...r, lines: [note] };
  }
  let file: string;
  let entry: Row;
  if (client === "claude") {
    const dir = d.env.CLAUDE_CONFIG_DIR;
    file = dir === undefined ? join(d.home, ".claude.json") : join(dir, ".claude.json");
    entry = { type: "stdio", ...BRIDGE, env: {} };
  } else {
    // Antigravity: current docs put the file in ~/.gemini/config; older setups used
    // ~/.gemini/antigravity, kept when it is the only one that exists.
    const current = join(d.home, ".gemini", "config", "mcp_config.json");
    const legacy = join(d.home, ".gemini", "antigravity", "mcp_config.json");
    file = !(await d.exists(current)) && (await d.exists(legacy)) ? legacy : current;
    entry = { ...BRIDGE };
  }
  const prev = await readIfExists(file);
  const r = await writeWithBackup(file, prev, setJsonServer(prev, entry), d.now());
  return { file, ...r, lines: [note] };
}
