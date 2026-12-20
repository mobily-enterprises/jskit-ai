import { after } from "node:test";
import createKnex from "knex";
import { createPackageTestKnex } from "@jskit-ai/database-runtime/server/testDatabases";
import { LOCAL_AUTH_MIGRATIONS, startLocalAuthRecords } from "./localAuthRuntime.js";

// Local sign-in's tables in a lettered copy of TEST_DB_NAME the file claims (createPackageTestKnex() on MySQL) and
// migrates once, while the file loads, dropped after its last test. Replaying the migrations costs about 80 DDL
// statements, 5 s on an idle MariaDB, so each test paying it ran out its 10 s limit when files ran at once; a test
// instead starts on the migrated tables with their rows deleted. Each test gets a Knex of its own on the copy,
// destroyed after it, with the provider started as an application starts it, and reaches its records through what
// the provider gives: the auth.local.backend and the owner APIs. A test that takes a migration down brings it up
// again, so the next finds the same tables.

// The file's claim: its teardown runs after the file's last test.
const migrated = await createPackageTestKnex({ after }, { environment: { ...process.env, DB_CLIENT: "mysql2" } });
for (const migration of LOCAL_AUTH_MIGRATIONS) await migration.up(migrated);

/** Deletes every row of the copy's tables, those a test made included, so the next test starts on empty tables. */
async function emptyTables() {
  const [tables] = await migrated.raw(
    "SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'"
  );
  await migrated.transaction(async (trx) => {
    // One connection, whose foreign key checks are back on before the pool gets it again.
    await trx.raw("SET SESSION foreign_key_checks = 0");
    try {
      for (const { name } of tables) await trx(name).delete();
    } finally {
      await trx.raw("SET SESSION foreign_key_checks = 1");
    }
  });
}

/**
 * @param {import("node:test").TestContext} context
 */
async function openLocalAuthDatabase(context) {
  await emptyTables();
  // The claim's own settings: its connection, pool and session settings.
  const knex = createKnex(migrated.client.config);
  context.after(() => knex.destroy());

  return Object.freeze({ knex, ...(await startLocalAuthRecords(knex)) });
}

export { openLocalAuthDatabase };
