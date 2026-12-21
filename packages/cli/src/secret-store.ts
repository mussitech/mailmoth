import { spawn } from "node:child_process";
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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
  /** Deletes the stored key and its login record (never the environment). */
  remove(): Promise<void>;
}

const SERVICE = "mailmoth";
const LOGIN_FILE = "login.json";
const ACCOUNT = "api-key";

export function credentialsPath(env: StoreDeps["env"], home: string, platform: NodeJS.Platform) {
  const base =
    platform === "win32"
      ? (env.APPDATA ?? join(home, "AppData", "Roaming"))
      : (env.XDG_CONFIG_HOME ?? join(home, ".config"));
  return join(base, "mailmoth", "credentials");
}

function hex(s: string): string {
  return Buffer.from(s, "utf8").toString("hex");
}

/** macOS Keychain through `security -i` (commands on stdin) and Linux Secret Service through `secret-tool`. */
function keychain(d: StoreDeps) {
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

async function writeSecretFile(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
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
  const kc = keychain(d);

  const getStored = async (): Promise<string | undefined> => {
    const fromKc = kc === undefined ? undefined : await kc.get();
    if (fromKc !== undefined && KEY_PATTERN.test(fromKc)) return fromKc;
    return readSecretFile(file, d.platform);
  };

  const store = async (key: string): Promise<string> => {
    if (kc !== undefined) {
      const r = await kc.set(key);
      if (r.code === 0 && (await kc.get()) === key) {
        await unlink(file).catch(() => {}); // no stale copy next to the keychain entry
        return kc.name;
      }
    }
    await writeSecretFile(file, key);
    // A keychain entry that could not be overwritten would still win on every read: drop it, then
    // prove that reads now return the new key, or fail loudly (never "saved" while the old key is used).
    if (kc !== undefined) await kc.del();
    if ((await getStored()) !== key) {
      throw new Error("the new key is not what reads return; remove the old keychain entry");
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
        await writeSecretFile(loginFile, JSON.stringify({ hash: keyHash(key), ...login })).catch(
          () => {},
        );
      }
      return where;
    },
    async remove() {
      if (kc !== undefined) await kc.del();
      await unlink(file).catch(() => {});
      await unlink(loginFile).catch(() => {});
      if ((await getStored().catch(() => "unreadable")) !== undefined) {
        throw new Error("the key is still there after deleting it");
      }
    },
  };
}
