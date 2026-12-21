import { createRequire } from "node:module";
import type * as Pw from "@playwright/test";
import {
  checkAccess,
  createTestInbox,
  DEFAULT_WAIT_MS,
  type MailmothFixtureOptions,
  newTag,
  peerProblem,
  resolveSlug,
  type TestInbox,
} from "./playwright-support.ts";
import { Mailmoth, type MailmothOptions } from "./sdk.ts";
import { isRow, str } from "./util.ts";

export type {
  LinkKind,
  MailmothFixtureOptions,
  Navigable,
  TestInbox,
  WaitOptions,
} from "./playwright-support.ts";
export type { ExpectFilter, ExpectOptions, ExpectResult } from "./sdk.ts";

/** `require("@playwright/test")` is the `test` function itself, with `test` and `expect` as properties. */
function isPlaywright(m: unknown): m is typeof Pw {
  return (
    (typeof m === "function" || isRow(m)) &&
    "test" in m &&
    typeof m.test === "function" &&
    "expect" in m &&
    typeof m.expect === "function"
  );
}

/**
 * The installed `@playwright/test`, or a clear error when it is missing or out of range. Loaded synchronously
 * on purpose: Playwright turns a test file's imports into `require()` in a CommonJS project, and `require()` of
 * an ES module that awaits at the top level fails (ERR_REQUIRE_ASYNC_MODULE).
 */
function loadPlaywright(): typeof Pw {
  const require = createRequire(import.meta.url);
  let version: string | undefined;
  try {
    const pkg: unknown = require("@playwright/test/package.json");
    version = isRow(pkg) ? str(pkg, "version") : undefined;
  } catch {
    version = undefined;
  }
  const problem = peerProblem(version);
  if (problem !== undefined) throw new Error(problem);
  const loaded: unknown = require("@playwright/test");
  if (!isPlaywright(loaded)) {
    throw new Error("@playwright/test did not load as expected; reinstall it and retry.");
  }
  return loaded;
}

const pw = loadPlaywright();

function clientOptions(o: MailmothFixtureOptions): MailmothOptions {
  return {
    ...(o.apiKey === undefined ? {} : { apiKey: o.apiKey }),
    ...(o.baseUrl === undefined ? {} : { baseUrl: o.baseUrl }),
  };
}

/** Kept back from the test's own timeout so our error, not "Test timeout exceeded", is what the user reads. */
const TEST_TIMEOUT_MARGIN_MS = 3000;

interface TestFixtures {
  /** A fresh `slug+tag@mailmoth.dev` inbox for this test, with OTP and link helpers. */
  inbox: TestInbox;
}

interface WorkerFixtures {
  mailmoth: MailmothFixtureOptions;
  mailmothSession: { client: Mailmoth; slug: string };
}

/** Playwright's `test` with the `inbox` fixture. Use it in place of the one from `@playwright/test`. */
export const test = pw.test.extend<TestFixtures, WorkerFixtures>({
  mailmoth: [{}, { option: true, scope: "worker" }],
  mailmothSession: [
    async ({ mailmoth }, use) => {
      const slug = resolveSlug(mailmoth, process.env);
      const client = new Mailmoth(clientOptions(mailmoth));
      await checkAccess(client, slug);
      await use({ client, slug });
    },
    { scope: "worker" },
  ],
  inbox: async ({ mailmothSession, mailmoth }, use, testInfo) => {
    const { client, slug } = mailmothSession;
    const started = Date.now();
    const tag = newTag(testInfo.workerIndex);
    const address = client.address(slug, tag);
    testInfo.annotations.push({ type: "mailmoth-inbox", description: address });
    await use(
      createTestInbox({
        client,
        address,
        tag,
        timeoutMs: mailmoth.timeoutMs ?? DEFAULT_WAIT_MS,
        remainingMs: () =>
          testInfo.timeout === 0
            ? undefined
            : testInfo.timeout - (Date.now() - started) - TEST_TIMEOUT_MARGIN_MS,
      }),
    );
  },
});

export const expect = pw.expect;
