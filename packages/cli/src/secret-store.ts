import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { KEY_ENV, KEY_PATTERN, keyHash } from "./config.ts";
import { isRow, str } from "./util.ts";

/** Runs a program with optional stdin. The secret only ever goes through stdin, never argv. */
export type Runner = (
  cmd: string,
  args: string[],
  stdin?: string,
) => Promise<{ code: number; stdout: string }>;

export const runProgram: Runner = (cmd, args, stdin) =>
  new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "ignore"], timeout: 5000 });
    let stdout = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.on("error", () => resolve({ code: 127, stdout: "" }));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout }));
    child.stdin.on("error", () => {});
    child.stdin.end(stdin ?? "");
  });

export interface StoreDeps {
  env: Record<string, string | undefined>;
  home: string;
  platform: NodeJS.Platform;
  run: Runner;
  /**
   * The OS user's real home (not `$HOME`), from `realUserHome()`. Required, so no caller can forget it:
   * the OS keychain is used only when `home` is that home. A temp HOME (tests, CI, containers) stays on
   * the file store, because the keychain is per user and would otherwise leak across those sandboxes.
   */
  userHome: string;
}

/** The OS user's home from the passwd entry, "" when unknown (which then counts as not the user's own). */
export function realUserHome(): string {
  try {
    return userInfo().homedir;
  } catch {
    return "";
  }
}

/** A failure with a stable code, so `login` can show it in the user's language. */
export type StoreErrorCode = "stale" | "owner" | "symlink" | "unsafe_dir" | "bad_env" | "keychain";
export class StoreError extends Error {
  readonly code: StoreErrorCode;
  constructor(code: StoreErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** `MAILMOTH_SECRET_STORE`: `file` or `keychain` (case-insensitive); unset decides by HOME. */
export const SECRET_STORE_ENV = "MAILMOTH_SECRET_STORE";

function sameDir(a: string, b: string): boolean {
  if (a === "" || b === "") return false;
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  return real(a) === real(b);
}

/** Unset: the keychain only for the OS user's own HOME. XDG_CONFIG_HOME plays no part in the choice. */
function keychainAllowed(d: StoreDeps): boolean {
  const raw = d.env[SECRET_STORE_ENV];
  if (raw === undefined || raw === "") return sameDir(d.home, d.userHome);
  const v = raw.toLowerCase();
  if (v === "file") return false;
  if (v === "keychain") return true;
  throw new StoreError(
    "bad_env",
    `${SECRET_STORE_ENV} must be "file" or "keychain", not "${raw}".`,
  );
}

/** What `mailmoth login` knows about the key it stored. Never the key itself. */
export interface LoginMeta {
  name: string;
  keyId: string;
  /** The first 12 characters of the key (the server's `prefix`). */
  prefix: string;
}

export interface SecretStore {
  /** Env var, then OS keychain, then the 0600 file. undefined when nothing is stored. */
  get(): Promise<string | undefined>;
  /** Like `get`, but never the environment: only what this machine keeps (keychain, then file). */
  getStored(): Promise<string | undefined>;
  /** The login record for exactly this key, or undefined (a key from `set-secret` has none). */
  login(key: string): Promise<LoginMeta | undefined>;
  /**
   * Keychain when it works (verified by reading back), else the 0600 file. Returns where it went.
   * `login` records that the key came from `mailmoth login`; without it any older record is dropped.
   */
  set(key: string, login?: LoginMeta): Promise<string>;
  /** Other keys kept on this machine besides the one `getStored` returns (file next to keychain). */
  extraKeys(): Promise<string[]>;
  /** Deletes every stored key and the login record (never the environment). */
  remove(): Promise<void>;
}

const SERVICE = "mailmoth";
const LOGIN_FILE = "login.json";
const ACCOUNT = "api-key";

/** An empty or relative value counts as unset (XDG spec): never a path relative to the cwd. */
function absoluteOr(value: string | undefined, fallback: string): string {
  return value !== undefined && isAbsolute(value) ? value : fallback;
}

export function credentialsPath(env: StoreDeps["env"], home: string, platform: NodeJS.Platform) {
  const base =
    platform === "win32"
      ? absoluteOr(env.APPDATA, join(home, "AppData", "Roaming"))
      : absoluteOr(env.XDG_CONFIG_HOME, join(home, ".config"));
  return join(base, "mailmoth", "credentials");
}

function hex(s: string): string {
  return Buffer.from(s, "utf8").toString("hex");
}

/** macOS Keychain through `security -i` (commands on stdin) and Linux Secret Service through `secret-tool`. */
function keychain(d: StoreDeps) {
  if (!keychainAllowed(d)) return undefined;
  if (d.platform === "darwin") {
    return {
      name: "macOS Keychain",
      get: async () => {
        const r = await d.run("security", [
          "find-generic-password",
          "-s",
          SERVICE,
          "-a",
          ACCOUNT,
          "-w",
        ]);
        return r.code === 0 ? r.stdout.trim() : undefined;
      },
      set: (key: string) =>
        d.run(
          "security",
          ["-i"],
          `add-generic-password -U -s ${SERVICE} -a ${ACCOUNT} -X ${hex(key)}\n`,
        ),
      del: () => d.run("security", ["delete-generic-password", "-s", SERVICE, "-a", ACCOUNT]),
    };
  }
  if (d.platform === "linux") {
    return {
      name: "Secret Service (secret-tool)",
      get: async () => {
        const r = await d.run("secret-tool", ["lookup", "service", SERVICE, "account", ACCOUNT]);
        return r.code === 0 ? r.stdout.trim() : undefined;
      },
      set: (key: string) =>
        d.run(
          "secret-tool",
          ["store", "--label=Mailmoth API key", "service", SERVICE, "account", ACCOUNT],
          key,
        ),
      del: () => d.run("secret-tool", ["clear", "service", SERVICE, "account", ACCOUNT]),
    };
  }
  return undefined;
}

const ownUid = () => (typeof process.getuid === "function" ? process.getuid() : undefined);

/** The config dir must be ours: a real directory, owned by this uid, not writable by others. */
async function checkDir(dir: string, platform: NodeJS.Platform): Promise<void> {
  if (platform === "win32") return;
  let st: Awaited<ReturnType<typeof lstat>>;
  try {
    st = await lstat(dir);
  } catch {
    return; // not there yet: mkdir creates it with 0700
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new StoreError("symlink", `${dir} is not a plain directory.`);
  }
  if (st.uid !== ownUid()) throw new StoreError("owner", `${dir} belongs to another user.`);
  // Others' write bit is never fine. Group write is (umask 002 with user-private groups is the Debian
  // and Ubuntu default) only when the group is this process's own primary group.
  const foreignGroupWrite = (st.mode & 0o020) !== 0 && st.gid !== process.getgid?.();
  if ((st.mode & 0o002) !== 0 || foreignGroupWrite) {
    throw new StoreError(
      "unsafe_dir",
      `${dir} is writable by other users. Run: chmod 700 "${dir}"`,
    );
  }
}

async function checkFile(path: string, platform: NodeJS.Platform): Promise<void> {
  if (platform === "win32") return;
  let st: Awaited<ReturnType<typeof lstat>>;
  try {
    st = await lstat(path);
  } catch {
    return;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new StoreError("symlink", `${path} is not a regular file.`);
  }
  if (st.uid !== ownUid()) throw new StoreError("owner", `${path} belongs to another user.`);
}

async function writeSecretFile(path: string, text: string, d: StoreDeps): Promise<void> {
  if (d.platform !== "win32") {
    // sudo: never create root-owned files inside the user's home.
    const homeOwner = await stat(d.home).then(
      (s) => s.uid,
      () => undefined,
    );
    if (homeOwner !== undefined && homeOwner !== ownUid()) {
      throw new StoreError("owner", `${d.home} belongs to another user (sudo?).`);
    }
  }
  await checkDir(dirname(path), d.platform);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await checkDir(dirname(path), d.platform);
  await checkFile(path, d.platform);
  const tmp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, `${text}\n`, { mode: 0o600, flag: "wx" });
    await chmod(tmp, 0o600); // the umask can only remove bits, but never rely on it
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

async function readSecretFile(path: string, platform: NodeJS.Platform) {
  await checkDir(dirname(path), platform);
  await checkFile(path, platform);
  let mode: number;
  try {
    mode = (await stat(path)).mode;
  } catch {
    return undefined;
  }
  if (platform !== "win32" && (mode & 0o077) !== 0) {
    throw new Error(`${path} is readable by other users. Run: chmod 600 "${path}"`);
  }
  return (await readFile(path, "utf8")).trim();
}

export function createStore(d: StoreDeps): SecretStore {
  const file = credentialsPath(d.env, d.home, d.platform);
  const loginFile = join(dirname(file), LOGIN_FILE);
  // Resolved per call: a bad MAILMOTH_SECRET_STORE fails the command that needs the store, with a clear
  // message, and never the ones that only use MAILMOTH_API_KEY.
  const kcOf = () => keychain(d);

  const readBoth = async () => {
    const kc = kcOf();
    const fromKc = kc === undefined ? undefined : await kc.get();
    return {
      fromKc: fromKc !== undefined && KEY_PATTERN.test(fromKc) ? fromKc : undefined,
      fromFile: await readSecretFile(file, d.platform),
    };
  };

  const getStored = async (): Promise<string | undefined> => {
    const { fromKc, fromFile } = await readBoth();
    return fromKc ?? fromFile;
  };

  const store = async (key: string): Promise<string> => {
    const kc = kcOf();
    if (kc !== undefined) {
      const r = await kc.set(key);
      if (r.code === 0 && (await kc.get()) === key) {
        await unlink(file).catch(() => {}); // no stale copy next to the keychain entry
        return kc.name;
      }
    }
    await writeSecretFile(file, key, d);
    // A keychain entry that could not be overwritten would still win on every read. Never delete it
    // here (a failed keychain may be the wrong one, and the entry is the user's): prove that reads
    // return the new key, or drop the file again and fail (never "saved" while the old key is used).
    if ((await getStored()) !== key) {
      await unlink(file).catch(() => {});
      throw new StoreError("stale", "an older key in the OS keychain still wins.");
    }
    return file;
  };

  return {
    async get() {
      const fromEnv = d.env[KEY_ENV];
      if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
      return getStored();
    },
    getStored,
    async extraKeys() {
      try {
        const { fromKc, fromFile } = await readBoth();
        return fromKc !== undefined && fromFile !== undefined && fromFile !== fromKc
          ? [fromFile]
          : [];
      } catch {
        return [];
      }
    },
    async login(key) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(await readFile(loginFile, "utf8"));
      } catch {
        return undefined;
      }
      if (!isRow(parsed) || str(parsed, "hash") !== keyHash(key)) return undefined;
      const name = str(parsed, "name");
      const keyId = str(parsed, "keyId");
      const prefix = str(parsed, "prefix");
      return name === undefined || keyId === undefined || prefix === undefined
        ? undefined
        : { name, keyId, prefix };
    },
    async set(key, login) {
      const where = await store(key);
      await unlink(loginFile).catch(() => {});
      // shortcut: the record is only a label for `whoami` and logout; if it cannot be written the
      // key still works and shows as a manual one. Never a reason to fail a stored login.
      if (login !== undefined) {
        await writeSecretFile(loginFile, JSON.stringify({ hash: keyHash(key), ...login }), d).catch(
          () => {},
        );
      }
      return where;
    },
    async remove() {
      const kc = kcOf();
      if (kc !== undefined) {
        const r = await kc.del();
        // "not found" is fine (the goal is no entry); any other failure must not read as success.
        if (r.code !== 0 && (await kc.get()) !== undefined) {
          throw new StoreError("keychain", "the OS keychain entry could not be removed.");
        }
      }
      await unlink(file).catch(() => {});
      await unlink(loginFile).catch(() => {});
      if ((await getStored().catch(() => "unreadable")) !== undefined) {
        throw new Error("the key is still there after deleting it");
      }
    },
  };
}
