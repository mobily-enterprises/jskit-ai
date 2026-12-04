import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

// `jskit test --databases` preloads testDatabaseFile.js into every test file's process. A unit file
// (`<name>.test.js`, not `<name>.integration.test.js`) takes no database: it would hold one while it ran and leave it to
// be restored after, though it never opened it. Its process may open none, so one that tries is refused, naming the fix.
const run = promisify(execFile);
const PRELOAD = fileURLToPath(new URL("../src/server/testDatabaseFile.js", import.meta.url));
const GUARD = fileURLToPath(new URL("../src/server/testDatabaseGuard.js", import.meta.url));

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
    env: { ...process.env, NODE_TEST_CONTEXT: "child-v8", JSKIT_TEST_DATABASES: root, JSKIT_TEST_DATABASE_GUARD: "" }
  });
  const seen = JSON.parse(stdout.trim().split("\n").at(-1));
  assert.equal(seen.databases, null, "the run's databases are not handed on");
  assert.match(seen.refusal, /orders\.test\.js/u);
  assert.match(seen.refusal, /name its file <name>\.integration\.test\.js/u);
});
