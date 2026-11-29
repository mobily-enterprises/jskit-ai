// Two sessions of one project on one server share its test databases' names. On 29 Nov 2026 one session's focused run
// restored the test database while another session's run prepared it, which failed on "SHOW CREATE TABLE `templates` -
// Table <name>_test.templates does not exist". The scenario each dialect's test runs: a run holds its test databases
// while it goes on; a second run, in a process of its own as another session's is, waits for it, then refuses, naming
// the first run's session, and leaves the first run's rows alone, as the migration history proof does; once the first
// run ends, another run takes the databases, and one whose process ends without its cleanup gives them up with it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import knexFactory from "knex";
import { createKnexMigrationConfig } from "../../src/server/knexMigrationConfig.js";
import { proveMigrationHistory, testDatabaseRun } from "../../src/server/testDatabases.js";

const NOTES = "exports.up = (knex) => knex.schema.createTable(\"notes\", (table) => {\n" +
  "  table.increments(\"id\");\n  table.string(\"text\");\n});\nexports.down = () => {};\n";

// Another session's run, of the settings in JSKIT_SECOND_RUN: prints what testDatabaseRun() answered, or why it
// refused, then ends its run; with `exit`, it removes the run's settings and ends without its cleanup.
const SECOND_RUN = (testDatabases, migrationConfig) => `import { rmSync } from "node:fs";
import { testDatabaseRun } from ${JSON.stringify(testDatabases)};
import { createKnexMigrationConfig } from ${JSON.stringify(migrationConfig)};
const { client, appRoot, waitMs, exit } = JSON.parse(process.env.JSKIT_SECOND_RUN);
const environment = process.env;
let run;
try {
  run = await testDatabaseRun({ knexConfig: createKnexMigrationConfig({ client, environment, appRoot }), environment,
    count: 1, appRoot, waitMs });
} catch (error) {
  process.stdout.write(JSON.stringify({ refused: error.message }));
}
if (run) {
  process.stdout.write(JSON.stringify({ summary: run.summary }));
  if (exit) rmSync(run.env.JSKIT_TEST_DATABASES, { recursive: true, force: true });
  else await run.cleanup();
}
`;

/** Runs SECOND_RUN in a process of its own, within 30 seconds: what it printed, its exit code and how long it took. */
async function secondRun(context, environment, settings) {
  const env = { ...environment, JSKIT_SECOND_RUN: JSON.stringify(settings) };
  delete env.NODE_TEST_CONTEXT;
  const code = SECOND_RUN(new URL("../../src/server/testDatabases.js", import.meta.url).href,
    new URL("../../src/server/knexMigrationConfig.js", import.meta.url).href);
  const started = performance.now();
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], { env, stdio: ["ignore", "pipe", "pipe"] });
  context.after(() => child.kill("SIGKILL"));
  let output = "";
  let errors = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { errors += chunk; });
  const [exitCode] = await once(child, "exit", { signal: AbortSignal.timeout(30_000) });
  return { ...JSON.parse(output || "{}"), exitCode, errors: errors.slice(0, 2000), ms: performance.now() - started };
}

/**
 * The scenario, on the test databases `environment`'s TEST_DB_NAME names, for a database user that may make them.
 * @param {import("node:test").TestContext} context
 * @param {{ client: "mysql2" | "pg", environment: Record<string, string | undefined>, holder: RegExp }} options
 *   `holder`: how the refusal names the first run's session.
 */
async function secondRunWaitsForTheFirst(context, { client, environment, holder }) {
  const appRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-test-run-lock-"));
  context.after(() => rm(appRoot, { recursive: true, force: true }));
  await mkdir(path.join(appRoot, "migrations"));
  await writeFile(path.join(appRoot, "migrations", "20200101000000_notes.cjs"), NOTES);
  const knexConfig = createKnexMigrationConfig({ client, environment, appRoot });
  const name = environment.TEST_DB_NAME;
  const first = await testDatabaseRun({ knexConfig, environment, count: 1, appRoot });
  let firstEnded = false;
  const endFirst = async () => {
    if (firstEnded) return;
    firstEnded = true;
    await first.cleanup();
  };
  const db = knexFactory({ client, connection: { ...knexConfig.connection, database: name }, pool: { min: 0, max: 1 } });
  try {
    // The first run's test writes a row, which another run's restore would take away.
    await db("notes").insert({ text: "the first run's" });
    const refused = await secondRun(context, environment, { client, appRoot, waitMs: 1000 });
    assert.match(refused.refused ?? JSON.stringify(refused),
      new RegExp(`^Another test run holds ${name} and its copies: ${holder.source}\\. This run waited 1s for it to end\\.`, "u"));
    assert.ok(refused.ms >= 1000, `refused after ${Math.round(refused.ms)}ms`);
    await assert.rejects(proveMigrationHistory({ knexConfig, environment, appRoot, waitMs: 1000 }),
      { message: new RegExp(`^Another test run holds ${name} and its copies: ${holder.source}\\.`, "u") });
    assert.deepEqual(await db("notes").pluck("text"), ["the first run's"]);
  } finally {
    await db.destroy();
    await endFirst();
  }
  const exited = await secondRun(context, environment, { client, appRoot, waitMs: 5000, exit: true });
  assert.match(exited.summary ?? JSON.stringify(exited), new RegExp(`^1 test database\\(s\\) from ${name} ready`, "u"));
  assert.equal(exited.exitCode, 0, exited.errors);
  // Its process ended without its cleanup, and its session, and the lock, with it.
  const last = await testDatabaseRun({ knexConfig, environment, count: 1, appRoot, waitMs: 5000 });
  await last.cleanup();
}

export { secondRunWaitsForTheFirst };
