#!/usr/bin/env node
import { access } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { run } from "./cli.ts";
import { openUrl } from "./open-url.ts";
import { readSecretFromPipe, readSecretHidden } from "./prompt.ts";
import { createStore, realUserHome, runProgram } from "./secret-store.ts";

const env = process.env;
const home = homedir();

// Ctrl-C aborts the running command instead of killing the process mid-write: login says
// "Cancelled" and stops polling, a wait stops sleeping.
const cancel = new AbortController();
process.once("SIGINT", () => cancel.abort());

const code = await run(process.argv.slice(2), {
  env,
  out: (t) => process.stdout.write(t),
  err: (t) => process.stderr.write(t),
  fetch,
  store: createStore({
    env,
    home,
    platform: process.platform,
    run: runProgram,
    userHome: realUserHome(),
  }),
  readSecret: () =>
    process.stdin.isTTY
      ? readSecretHidden(process.stdin, process.stderr)
      : readSecretFromPipe(process.stdin),
  stdin: process.stdin,
  writeLine: (l) => process.stdout.write(`${l}\n`),
  install: {
    env,
    home,
    now: Date.now,
    exists: (p) =>
      access(p).then(
        () => true,
        () => false,
      ),
  },
  now: Date.now,
  sleep: (ms, signal) =>
    sleep(ms, undefined, signal === undefined ? {} : { signal }).then(() => {}),
  interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
  ask: async (question) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    rl.on("SIGINT", () => cancel.abort());
    try {
      return await rl.question(question, { signal: cancel.signal });
    } finally {
      rl.close();
    }
  },
  openUrl: (url) => openUrl(url, process.platform, env),
  signal: cancel.signal,
  hostname,
  platform: process.platform,
});
process.exitCode = code;
