import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { testEnvironment } from "../../../tooling/test-support/testEnvironment.mjs";

// `jskit test --databases` preloads testDatabaseFile.js into every test file's process. A unit file
// (`<name>.test.js`, not `<name>.integration.test.js`) takes no database: it would hold one while it ran and leave it to
// be restored after, though it never opened it. Its process may open none, so one that tries is refused, naming the fix.
const run = promisify(execFile);
const PRELOAD = fileURLToPath(new URL("../src/server/testDatabaseFile.js", import.meta.url));
const GUARD = fileURLToPath(new URL("../src/server/testDatabaseGuard.js", import.meta.url));

/**
 * A test file's environment as `jskit test --databases` gives it: a test-only environment (the run's network guard
 * among it), never the rest of the shell's, then `variables`.
 */
function childEnvironment(variables) {
  return testEnvironment({ NODE_TEST_CONTEXT: "child-v8", JSKIT_TEST_DATABASE_GUARD: "", ...variables });
}

test("a unit test file of a jskit test --databases run takes no database, and may open none", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-unit-file-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, "orders.test.js");
  await writeFile(file, [
    `import { refuseNonTestDatabase } from ${JSON.stringify(GUARD)};`,
    "let refusal = '';",
    "try { refuseNonTestDatabase(process.env, 'app_dev'); } catch (error) { refusal = error.message; }",
    "console.log(JSON.stringify({ databases: process.env.JSKIT_TEST_DATABASES ?? null, refusal }));",
    ""
  ].join("\n"));
  // The run's directory holds no settings: a unit file never reads them.
  const { stdout } = await run(process.execPath, ["--import", PRELOAD, file], {
    env: childEnvironment({ JSKIT_TEST_DATABASES: root })
  });
  const seen = JSON.parse(stdout.trim().split("\n").at(-1));
  assert.equal(seen.databases, null, "the run's databases are not handed on");
  assert.match(seen.refusal, /orders\.test\.js/u);
  assert.match(seen.refusal, /name its file <name>\.integration\.test\.js/u);
});

test("a database test file that finds every database of the run taken for 60s stops, saying so, and takes none", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-claim-timeout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, "orders.integration.test.js");
  await writeFile(file, "console.log('the file ran');\n");
  await writeFile(path.join(root, "settings.json"), JSON.stringify({
    databases: ["app_test_1", "app_test_2"],
    snapshot: "app_test_0",
    knexConfig: { client: "mysql2", connection: { host: "127.0.0.1", port: 3306, user: "test", password: "" } }
  }));
  // Both held by this test's own process, which is running, so neither lock is taken as stale.
  for (const index of [0, 1]) await writeFile(path.join(root, `${index}.lock`), String(process.pid));
  // The clock, the one double: each reading is 20 s after the last, so the claim's 60 s pass in a few of its 25 ms waits.
  const clock = path.join(root, "clock.mjs");
  await writeFile(clock, "const start = Date.now();\nlet readings = 0;\nDate.now = () => start + 20_000 * readings++;\n");
  const failed = await run(process.execPath, ["--import", clock, "--import", PRELOAD, file], {
    env: childEnvironment({ JSKIT_TEST_DATABASES: root })
  }).then(() => null, (error) => error);
  assert.ok(failed, "the file's process failed");
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /Error: No test database came free within 60s\./u);
  assert.equal(failed.stdout, "", "the test file never ran");
  for (const index of [0, 1]) assert.equal(await readFile(path.join(root, `${index}.lock`), "utf8"), String(process.pid));
});
