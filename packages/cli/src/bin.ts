#!/usr/bin/env node
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { run } from "./cli.ts";
import { readSecretFromPipe, readSecretHidden } from "./prompt.ts";
import { createStore, runProgram } from "./secret-store.ts";

const env = process.env;
const home = homedir();

const code = await run(process.argv.slice(2), {
  env,
  out: (t) => process.stdout.write(t),
  err: (t) => process.stderr.write(t),
  fetch,
  store: createStore({ env, home, platform: process.platform, run: runProgram }),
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
  sleep: (ms) => sleep(ms),
});
process.exitCode = code;
