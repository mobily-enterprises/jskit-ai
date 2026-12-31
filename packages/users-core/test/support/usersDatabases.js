import { after } from "node:test";
import { fileURLToPath } from "node:url";
import { createPackageTestKnex } from "@jskit-ai/database-runtime/server/testDatabases";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createTestResourceRuntime } from "@jskit-ai/resource-runtime/test";
import { createUsersExtensions } from "../../src/server/usersExtensions.js";
import { createUsersIdentity } from "../../src/server/usersIdentity.js";
import { userProfileTableResource } from "../../src/shared/resources/userProfileResource.js";
import { userSettingsTableResource } from "../../src/shared/resources/userSettingsResource.js";

// The migrated users tables in a database of the test file's own, made on first use and dropped when the file ends:
// on MariaDB/MySQL a lettered copy of TEST_DB_NAME that createPackageTestKnex() claims (the file's suffix is not
// used), on PostgreSQL a schema in TEST_DB_NAME named after TEST_DB_NAME, the file's suffix and the process id. Each
// test keeps to its own users. The tables come from Knex's own run of the package's migrations folder, so they are made
// by the migrations production runs, in the order it runs them (the collation migration included).
const MIGRATIONS_DIRECTORY = fileURLToPath(new URL("../../migrations", import.meta.url));

/**
 * users.profiles, users.settings and the projector on `knex`'s users tables, owned as UsersIdentityProvider owns
 * them; `rowPolicy` narrows the users table as an owner's row policy would.
 * @param {import("knex").Knex} knex
 * @param {{ rowPolicy?: Function }} [options]
 */
async function ownUsers(knex, { rowPolicy } = {}) {
  const runtime = await createTestResourceRuntime({ knex, logger: silentLogger });
  const profilesEntry = rowPolicy ? { resource: userProfileTableResource, rowPolicy } : userProfileTableResource;
  const resources = await runtime.own("users.identity", [profilesEntry, userSettingsTableResource]);
  const identity = createUsersIdentity({ resources, extensions: createUsersExtensions() });
  // Background work's context, as a feature declaring a systemScope receives it.
  const systemContext = runtime.declareSystemScope("users.identity", "import users")("users test import");
  return Object.freeze({ knex, resources, systemContext, ...identity });
}

async function migratedUsers(knex, schemaName) {
  await knex.migrate.latest({ directory: MIGRATIONS_DIRECTORY, loadExtensions: [".cjs"], ...(schemaName ? { schemaName } : {}) });
  const owned = await ownUsers(knex);
  return Object.freeze({ ...owned, ownedWith: (options) => ownUsers(knex, options) });
}

// A lettered copy of TEST_DB_NAME, claimed with createPackageTestKnex() on MySQL; its teardown is one of the file's.
async function openMysqlDatabase(_suffix, cleanups) {
  const knex = await createPackageTestKnex({ after: (cleanup) => cleanups.push(cleanup) }, { environment: { ...process.env, DB_CLIENT: "mysql2" } });
  return migratedUsers(knex);
}

// A schema of the file's own in TEST_DB_NAME, made with createPackageTestKnex(), whose session is in UTC as an
// application's connection is; its teardown is one of the file's.
async function openPostgresSchema(_suffix, cleanups) {
  const knex = await createPackageTestKnex({ after: (cleanup) => cleanups.push(cleanup) }, { environment: { ...process.env, DB_CLIENT: "pg" } });
  return migratedUsers(knex, knex.client.config.searchPath[0]);
}

function fileDatabase(openDatabase, suffix) {
  const cleanups = [];
  let opening = null;
  after(async () => {
    if (opening) await opening.catch(() => {});
    for (const cleanup of cleanups) await cleanup();
  });
  return Object.freeze({
    open() {
      opening ??= openDatabase(suffix, cleanups);
      return opening;
    }
  });
}

/**
 * The file's MariaDB/MySQL database, a lettered copy of TEST_DB_NAME claimed with createPackageTestKnex(): call it at
 * the file's top level, then `await open()` in each test after requireTestDatabase(). The database is claimed,
 * recreated empty, by the first test that opens it and dropped after the file's tests. Its `ownedWith({ rowPolicy })`
 * owns the same tables again, narrowed.
 * @param {string} suffix A short name for the test file, such as "users_repos"; on MariaDB/MySQL it names nothing, as
 *   the lettered copy is the file's own.
 */
function usersDatabase(suffix) {
  return fileDatabase(openMysqlDatabase, suffix);
}

/**
 * The file's PostgreSQL schema in TEST_DB_NAME, used as usersDatabase() is. Its tests skip with
 * skipUnlessDialect("pg") on a run for another database.
 * @param {string} suffix A short name for the test file; on PostgreSQL it names nothing, as the schema is the file's
 *   own.
 */
function postgresUsersDatabase(suffix) {
  return fileDatabase(openPostgresSchema, suffix);
}

export { postgresUsersDatabase, usersDatabase };
