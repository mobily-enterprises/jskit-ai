import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import knexFactory from "knex";
import { createKnexMigrationConfig } from "../src/server/knexMigrationConfig.js";
import { RUN_SETTINGS_FILE, claimTestDatabaseCopy, requireTestDatabase, testDatabaseRun } from "../src/server/testDatabases.js";

// claimTestDatabaseCopy() on MySQL and MariaDB, in a `jskit test --databases` run of the test's own on TEST_DB_NAME
// (DB_HOST, DB_PORT, DB_USER and DB_PASSWORD).
const BOOKS = `exports.up = async (knex) => {
  await knex.schema.createTable("books", (table) => { table.increments("id"); table.string("title"); });
  await knex("books").insert({ title: "Written by the migration" });
};
exports.down = () => {};
`;

/** A test context whose teardown the test runs itself, to see what it drops. */
function teardown() {
  const cleanups = [];
  return {
    context: { after: (cleanup) => cleanups.push(cleanup) },
    run: async () => {
      for (const cleanup of cleanups.reverse()) await cleanup();
    }
  };
}

test("claimTestDatabaseCopy() with empty: true gives a test another database with no tables, dropped in its teardown", async (context) => {
  const name = requireTestDatabase(process.env);
  const appRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-test-database-copy-mysql-"));
  await mkdir(path.join(appRoot, "migrations"), { recursive: true });
  await writeFile(path.join(appRoot, "migrations", "20200101000000_books.cjs"), BOOKS);
  // As a `jskit test --databases` run: connected as the app is, its copies named after TEST_DB_NAME.
  const environment = { ...process.env, DB_CLIENT: "mysql2", TEST_DB_NAME: name };
  const knexConfig = createKnexMigrationConfig({ client: "mysql2", environment, appRoot });
  const run = await testDatabaseRun({ knexConfig, environment, count: 1, appRoot });
  context.after(async () => {
    await run.cleanup();
    await rm(appRoot, { recursive: true, force: true });
  });
  const fileEnvironment = { ...environment, DB_NAME: `${name}_1`, TEST_DB_NAME: `${name}_1`, JSKIT_DESIGNATED_TEST_DB_NAME: name,
    JSKIT_TEST_DATABASE_SETTINGS: path.join(run.env.JSKIT_TEST_DATABASES, RUN_SETTINGS_FILE) };

  const scratch = teardown();
  const [full, empty] = await Promise.all([
    claimTestDatabaseCopy(scratch.context, { environment: fileEnvironment }),
    claimTestDatabaseCopy(scratch.context, { environment: fileEnvironment, empty: true })
  ]);
  const admin = knexFactory({ client: "mysql2", connection: { ...knexConfig.connection, database: undefined }, pool: { min: 0, max: 1 } });
  context.after(() => admin.destroy());
  try {
    assert.notEqual(full.database, empty.database);
    assert.deepEqual(await full.knex("books").pluck("title"), ["Written by the migration"]);
    const [tables] = await empty.knex.raw("SHOW TABLES");
    assert.deepEqual(tables, [], "an empty claim restores nothing");
    await empty.knex.schema.createTable("held", (table) => table.increments("id"));
  } finally {
    await scratch.run();
  }
  const [left] = await admin.raw("SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA WHERE SCHEMA_NAME IN (?, ?)",
    [full.database, empty.database]);
  assert.deepEqual(left, []);
});
