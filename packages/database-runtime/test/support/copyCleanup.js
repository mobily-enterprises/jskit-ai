// A workspace is meant to fit in about 10 GB, and a run's copies of its test database are each the schema's full size:
// on 17 Dec 2026 a MariaDB workspace held 56 test databases (5.2 GB) beside a 3 GB development database, and a
// PostgreSQL one 169. The scenarios each dialect's test runs (testDatabaseCopies.js): a run leaves only its test
// database and the snapshot; a run that was killed leaves copies that the next run drops before it makes its own; and a
// run never touches another test database name's databases (another session's) nor a copy a test has claimed.
//
// They run beside the other test files of a run that use the same TEST_DB_NAME, so they never drop its databases
// themselves, and look at its numbered copies only while they hold its run lock, when no other run makes any.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import knexFactory from "knex";
import { createKnexMigrationConfig } from "../../src/server/knexMigrationConfig.js";
import { testDatabaseRun } from "../../src/server/testDatabases.js";
import { holdTestDatabases } from "../../src/server/testDatabaseRunLock.js";

const BOOKS = "exports.up = (knex) => knex.schema.createTable(\"books\", (table) => {\n" +
  "  table.increments(\"id\");\n  table.string(\"title\");\n});\nexports.down = () => {};\n";

// A run in a process of its own that is killed: it starts a run of the settings in JSKIT_KILLED_RUN, says so, and waits
// to be killed, never reaching its cleanup.
const KILLED_RUN = (testDatabases, migrationConfig) => `import { testDatabaseRun } from ${JSON.stringify(testDatabases)};
import { createKnexMigrationConfig } from ${JSON.stringify(migrationConfig)};
const { client, appRoot, count } = JSON.parse(process.env.JSKIT_KILLED_RUN);
const environment = process.env;
const run = await testDatabaseRun({ knexConfig: createKnexMigrationConfig({ client, environment, appRoot }), environment,
  count, appRoot });
process.stdout.write(JSON.stringify({ concurrency: run.concurrency }) + "\\n");
setInterval(() => {}, 1000);
`;

/**
 * The scenario's fixture: an application with one migration, its environment naming `name` as TEST_DB_NAME, a
 * connection to the server, the databases on it named exactly as given, and `name`'s numbered copies seen while
 * holding its run lock.
 * @param {import("node:test").TestContext} context
 * @param {{ client: "mysql2" | "pg", environment: Record<string, string | undefined>, name: string, server?: string }} options
 *   `server`: a database the admin connection opens (PostgreSQL needs one; MySQL and MariaDB none).
 */
async function cleanupFixture(context, { client, environment, name, server }) {
  // The test's teardown, last added first (node:test runs a test's after hooks in the order they were added).
  const teardown = [];
  const later = (step) => teardown.push(step);
  context.after(async () => {
    for (const step of teardown.reverse()) await step();
  });
  const appRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-test-copy-cleanup-"));
  later(() => rm(appRoot, { recursive: true, force: true }));
  await mkdir(path.join(appRoot, "migrations"));
  await writeFile(path.join(appRoot, "migrations", "20200101000000_books.cjs"), BOOKS);
  const runEnvironment = { ...environment, TEST_DB_NAME: name };
  const knexConfig = createKnexMigrationConfig({ client, environment: runEnvironment, appRoot });
  const admin = knexFactory({ client, connection: { ...knexConfig.connection, database: server }, pool: { min: 0, max: 2 } });
  later(() => admin.destroy());
  const all = async () => (client === "pg"
    ? (await admin.raw("SELECT datname AS name FROM pg_database")).rows
    : (await admin.raw("SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA"))[0]).map((row) => row.name);
  const present = async (names) => {
    const on = new Set(await all());
    return names.filter((database) => on.has(database));
  };
  const numbered = new RegExp(`^${name}_[1-9][0-9]*$`, "u");
  // The run's numbered copies left on the server, looked at while no other run can make one.
  const numberedCopies = async () => {
    const held = await holdTestDatabases(knexConfig, name);
    try {
      return (await all()).filter((database) => numbered.test(database)).sort();
    } finally {
      await held.release();
    }
  };
  const snapshot = client === "pg" ? `${name}_snapshot` : `${name}_0`;
  return { appRoot, runEnvironment, knexConfig, admin, present, numberedCopies, snapshot, later };
}

/** A run of three files at once and two spares, ended by its cleanup, leaves only TEST_DB_NAME and the snapshot. */
async function runLeavesOnlyItsDatabaseAndSnapshot(context, options) {
  const { name } = options;
  const { appRoot, runEnvironment, knexConfig, present, numberedCopies, snapshot } = await cleanupFixture(context, options);
  const run = await testDatabaseRun({ knexConfig, environment: runEnvironment, count: 3, spares: 2, appRoot });
  assert.equal(run.concurrency, 3, run.summary);
  const ended = await run.cleanup();
  assert.equal(ended.failure, "");
  assert.match(ended.summary, new RegExp(`dropped \\d+ test database copy\\(ies\\) of ${name}`, "u"));
  assert.deepEqual(await numberedCopies(), []);
  assert.deepEqual(await present([name, snapshot]), [name, snapshot], "TEST_DB_NAME and its snapshot stay");
}

/**
 * A run killed in its own process (SIGKILL: no cleanup ran) leaves its copies; the next run drops them before it makes
 * its own, and leaves none either.
 */
async function nextRunDropsWhatAKilledRunLeft(context, options) {
  const { client, name } = options;
  const { appRoot, runEnvironment, knexConfig, present, numberedCopies, snapshot } = await cleanupFixture(context, options);
  const env = { ...runEnvironment, JSKIT_KILLED_RUN: JSON.stringify({ client, appRoot, count: 3 }) };
  delete env.NODE_TEST_CONTEXT;
  const code = KILLED_RUN(new URL("../../src/server/testDatabases.js", import.meta.url).href,
    new URL("../../src/server/knexMigrationConfig.js", import.meta.url).href);
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], { env, stdio: ["ignore", "pipe", "pipe"] });
  context.after(() => child.kill("SIGKILL"));
  let output = "";
  let errors = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { errors += chunk; });
  const deadline = Date.now() + 60_000;
  while (!output.includes("concurrency") && child.exitCode === null && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.match(output, /"concurrency":3/u, errors);
  child.kill("SIGKILL");
  await once(child, "exit");
  // Its lock went with its session; its copies did not.
  assert.deepEqual(await numberedCopies(), [`${name}_1`, `${name}_2`], "the killed run's copies");

  // A run of one file: before it makes anything, the copies the killed run left go.
  const run = await testDatabaseRun({ knexConfig, environment: runEnvironment, count: 1, appRoot });
  try {
    assert.match(run.summary, new RegExp(`dropped \\d+ test database copy\\(ies\\) of ${name}`, "u"));
  } finally {
    await run.cleanup();
  }
  assert.deepEqual(await numberedCopies(), []);
  assert.deepEqual(await present([name, snapshot]), [name, snapshot]);
}

/**
 * Another session's test databases (another TEST_DB_NAME: its own, its snapshot and copies) are never touched, nor a
 * lettered copy a test has claimed and is connected to, which the run names as kept.
 * @param {import("node:test").TestContext} context
 * @param {{ client: "mysql2" | "pg", other: string }} options `other`: the other session's TEST_DB_NAME.
 */
async function runTouchesNoOtherSessionsDatabases(context, options) {
  const { client, name, other } = options;
  const { appRoot, runEnvironment, knexConfig, admin, present, later } = await cleanupFixture(context, options);
  const theirs = [other, client === "pg" ? `${other}_snapshot` : `${other}_0`, `${other}_1`, `${other}_b`];
  // Only those this test makes are dropped after it: another session's own stay as they were.
  const before = await present(theirs);
  later(async () => {
    for (const database of theirs.filter((database) => !before.includes(database))) {
      await admin.raw("DROP DATABASE IF EXISTS ??", [database]).catch(() => {});
    }
  });
  for (const database of theirs.filter((database) => !before.includes(database))) await admin.raw("CREATE DATABASE ??", [database]);

  // A lettered copy a test claimed, as claimTestDatabaseCopy() and a package test claim one, and is connected to.
  const claimed = `${name}_a`;
  const claim = knexFactory({ client, connection: { ...knexConfig.connection, database: client === "pg" ? options.server : undefined },
    pool: { min: 1, max: 1 } });
  const lock = client === "pg" ? "SELECT pg_advisory_lock(hashtext(?))" : "SELECT GET_LOCK(?, 10)";
  const claimSession = await claim.client.acquireConnection();
  const onClaim = (sql, bindings) => claim.raw(sql, bindings).connection(claimSession);
  const user = knexFactory({ client, connection: { ...knexConfig.connection, database: claimed }, pool: { min: 1, max: 1 } });
  // The user's session goes, then the claim drops its copy and gives its session back, which its pool waits for.
  later(async () => {
    await user.destroy();
    await onClaim("DROP DATABASE IF EXISTS ??", [claimed]).catch(() => {});
    await claim.client.releaseConnection(claimSession);
    await claim.destroy();
  });
  await onClaim(lock, [claimed]);
  await onClaim("DROP DATABASE IF EXISTS ??", [claimed]);
  await onClaim("CREATE DATABASE ??", [claimed]);
  await user.raw("SELECT 1");

  const run = await testDatabaseRun({ knexConfig, environment: runEnvironment, count: 2, appRoot });
  const ended = await run.cleanup();
  assert.match(ended.summary, new RegExp(`kept ${claimed}, which a session is connected to`, "u"));
  assert.deepEqual(await present([claimed]), [claimed]);
  assert.deepEqual(await present(theirs), theirs, "another session's databases are all there");
}

export { nextRunDropsWhatAKilledRunLeft, runLeavesOnlyItsDatabaseAndSnapshot, runTouchesNoOtherSessionsDatabases };
