import { after } from "node:test";
import knexLib from "knex";
import { createPackageTestKnex } from "@jskit-ai/database-runtime/server/testDatabases";
import { LOCAL_AUTH_MIGRATIONS, startLocalAuthRecords } from "./localAuthRuntime.js";

// Local sign-in's tables in a PostgreSQL schema of the test file's own in TEST_DB_NAME (createPackageTestKnex's, whose
// session is in UTC as an application's connection is), migrated once, at the file's first test, and dropped after its
// last, as mysqlLocalAuth.js does on
// MariaDB/MySQL: a test starts on the migrated tables with their rows deleted instead of replaying the migrations
// into a schema of its own. Nothing connects until a test opens the database, so a file skipped on another database's
// run never reaches PostgreSQL. Each test gets a Knex of its own on the schema, destroyed after it, with the provider
// started as an application starts it. A test that takes a migration down brings it up again, so the next finds the
// same tables.

let migrated = null;
const cleanups = [];

/** The file's migrated schema and the Knex that migrated it, made at the first call. */
function migratedSchema() {
  migrated ??= (async () => {
    const knex = await createPackageTestKnex(
      { after: (cleanup) => cleanups.push(cleanup) },
      { environment: { ...process.env, DB_CLIENT: "pg" } }
    );
    for (const migration of LOCAL_AUTH_MIGRATIONS) await migration.up(knex);
    return { knex, schema: knex.client.config.searchPath[0] };
  })();
  return migrated;
}

after(async () => {
  if (migrated) await migrated.catch(() => {});
  for (const cleanup of cleanups) await cleanup();
});

/** Deletes every row of the schema's tables, those a test made included, so the next test starts on empty tables. */
async function emptyTables({ knex, schema }) {
  const tables = await knex("pg_tables").where({ schemaname: schema }).pluck("tablename");
  if (tables.length === 0) return;
  await knex.raw(`TRUNCATE TABLE ${tables.map(() => "??").join(", ")} RESTART IDENTITY CASCADE`, tables);
}

/**
 * @param {import("node:test").TestContext} context
 */
async function openPostgresLocalAuth(context) {
  const file = await migratedSchema();
  await emptyTables(file);
  // The schema's own settings: its connection, search path and pool, whose connections open in UTC.
  const knex = knexLib(file.knex.client.config);
  context.after(() => knex.destroy());

  return Object.freeze({ knex, ...(await startLocalAuthRecords(knex)) });
}

export { openPostgresLocalAuth };
