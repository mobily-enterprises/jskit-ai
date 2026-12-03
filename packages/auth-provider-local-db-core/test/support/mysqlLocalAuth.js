import { createPackageTestKnex } from "@jskit-ai/database-runtime/server/testDatabases";
import { LOCAL_AUTH_MIGRATIONS, startLocalAuthRecords } from "./localAuthRuntime.js";

// Local sign-in's tables in a lettered copy of TEST_DB_NAME the test claims (createPackageTestKnex() on MySQL),
// dropped after the test, with the provider started as an application starts it. The test reaches its records through
// what the provider gives: the auth.local.backend and the owner APIs.

/**
 * @param {import("node:test").TestContext} context
 */
async function openLocalAuthDatabase(context) {
  const knex = await createPackageTestKnex(context, { environment: { ...process.env, DB_CLIENT: "mysql2" } });
  for (const migration of LOCAL_AUTH_MIGRATIONS) await migration.up(knex);

  return Object.freeze({ knex, ...(await startLocalAuthRecords(knex)) });
}

export { openLocalAuthDatabase };
