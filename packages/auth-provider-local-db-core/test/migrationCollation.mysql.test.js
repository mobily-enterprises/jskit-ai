import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test, { after } from "node:test";
import knexLib from "knex";
import { createPackageTestKnex } from "@jskit-ai/database-runtime/server/testDatabases";

// Local auth's migrations on a MariaDB/MySQL database whose default collation is not its tables', as when a dump is
// restored onto a server with another default. Knex runs them as an application does: every file of the migrations
// directory, sorted, that it has not recorded. A released migration created its table in the database's default, so
// MariaDB refused auth_local_second_factors' key to auth_local_users (errno 150) and left the database half-migrated.

const MIGRATIONS = path.resolve(import.meta.dirname, "../migrations");
const require = createRequire(import.meta.url);
// The files an application ran before this fix: every migration but the "-collation" companions.
const RELEASED = readdirSync(MIGRATIONS).filter((file) => file.endsWith(".cjs") && !file.endsWith("-collation.cjs")).sort();
// What an application on a catalog before 0.2.36 had run; moving to 0.2.92 then ran five more migrations and failed on
// the sixth, auth_local_db_users_second_factors.cjs.
const EARLY = Object.freeze(["auth_local_db_initial.cjs", "auth_local_db_oauth.cjs", "auth_local_db_protection.cjs"]);
const TABLES_COLLATION = "utf8mb4_general_ci";
const OTHER_DEFAULT = "utf8mb4_unicode_ci";
const SECOND_FACTOR_KEY = "fk_auth_local_second_factors_user";

// The file's claims and Knexes. This hook runs first among the file's after hooks, so none of them closes a Knex a
// preparation still uses.
const preparations = [];
after(() => Promise.allSettled(preparations));

/**
 * A lettered copy of TEST_DB_NAME the file claims (createPackageTestKnex() on MySQL), dropped after the file's last
 * test, with the collation as its default, and a Knex on it.
 * @param {string} collation
 */
async function openDatabase(collation) {
  let knex = null;
  // Added before the claim's, so this Knex closes before the claim's teardown drops the copy.
  after(() => knex?.destroy());
  const claimed = await createPackageTestKnex({ after }, { environment: { ...process.env, DB_CLIENT: "mysql2" } });
  const { database: name } = claimed.client.config.connection;
  const connect = () => knexLib({ client: "mysql2", connection: claimed.client.config.connection, pool: { min: 0, max: 2 } });
  await claimed.raw(`ALTER DATABASE ?? CHARACTER SET utf8mb4 COLLATE ${collation}`, [name]);
  knex = connect();
  return Object.freeze({
    knex,
    // The database's default changes under its tables, as restoring a dump onto another server's default does. A
    // connection keeps the default it found when it chose the database, so the Knex it answers connects anew.
    async restoredWithDefault(other) {
      await claimed.raw(`ALTER DATABASE ?? CHARACTER SET utf8mb4 COLLATE ${other}`, [name]);
      await knex.destroy();
      knex = connect();
      return knex;
    }
  });
}

/** The error the work rejects with, or null when it resolves. */
async function rejectionOf(work) {
  try {
    await work;
  } catch (error) {
    return error;
  }
  return null;
}

/** Runs these released files, as an application on the release that shipped them did. */
function migrateReleased(knex, files) {
  return knex.migrate.latest({
    migrationSource: {
      getMigrations: async () => files,
      getMigrationName: (file) => file,
      getMigration: async (file) => require(path.join(MIGRATIONS, file))
    }
  });
}

/** Runs the migrations directory as it is now, with the settings createKnexMigrationConfig gives a package's. */
function migrate(knex) {
  return knex.migrate.latest({ directory: [MIGRATIONS], extension: "cjs", sortDirsSeparately: true });
}

/** Each local auth table's collation. */
async function collations(knex) {
  const [rows] = await knex.raw(
    "SELECT TABLE_NAME AS name, TABLE_COLLATION AS collation FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME LIKE 'auth\\_local\\_%' ORDER BY TABLE_NAME"
  );
  return Object.fromEntries(rows.map(({ name, collation }) => [name, collation]));
}

/** The migrations Knex has recorded, sorted. */
async function recorded(knex) {
  return (await knex("knex_migrations").pluck("name")).sort();
}

/** Whether auth_local_second_factors has its key to auth_local_users. */
async function hasSecondFactorKey(knex) {
  const [rows] = await knex.raw(
    "SELECT 1 FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND CONSTRAINT_NAME = ? AND TABLE_NAME = 'auth_local_second_factors' AND REFERENCED_TABLE_NAME = 'auth_local_users'",
    [SECOND_FACTOR_KEY]
  );
  return rows.length === 1;
}

/** The whole schema of the database's tables but Knex's own: tables, columns, indexes and keys. */
async function schemaOf(knex) {
  const outsideKnex = "TABLE_SCHEMA = DATABASE() AND TABLE_NAME NOT LIKE 'knex\\_migrations%'";
  const [tables] = await knex.raw(`SELECT TABLE_NAME, ENGINE, TABLE_COLLATION FROM information_schema.TABLES WHERE ${outsideKnex} ORDER BY 1`);
  const [columns] = await knex.raw(
    `SELECT TABLE_NAME, COLUMN_NAME, ORDINAL_POSITION, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, CHARACTER_SET_NAME, COLLATION_NAME, EXTRA
      FROM information_schema.COLUMNS WHERE ${outsideKnex} ORDER BY 1, 3`
  );
  const [indexes] = await knex.raw(
    `SELECT TABLE_NAME, INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME FROM information_schema.STATISTICS WHERE ${outsideKnex} ORDER BY 1, 2, 4`
  );
  const [keys] = await knex.raw(
    `SELECT TABLE_NAME, CONSTRAINT_NAME, REFERENCED_TABLE_NAME, UPDATE_RULE, DELETE_RULE FROM information_schema.REFERENTIAL_CONSTRAINTS
      WHERE CONSTRAINT_SCHEMA = DATABASE() ORDER BY 1, 2`
  );
  return { tables, columns, indexes, keys };
}

const account = { id: "usr_ada", email: "ada@example.com", display_name: "Ada", password_algorithm: "scrypt", password_version: "1",
  password_salt: "salt", password_hash: "hash", disabled: false, created_at: "2026-11-01 08:00:00", updated_at: "2026-11-01 08:00:00" };
const usedPass = { id: "c0ffee", expires_at: "2026-12-01 08:00:00", created_at: "2026-11-01 08:00:00" };

const ALL_MIGRATIONS = readdirSync(MIGRATIONS).filter((file) => file.endsWith(".cjs")).sort();

/** A database of TABLES_COLLATION that ran EARLY, then restored with OTHER_DEFAULT as its default. */
async function restoredAfterEarly() {
  const database = await openDatabase(TABLES_COLLATION);
  await migrateReleased(database.knex, EARLY);
  return database.restoredWithDefault(OTHER_DEFAULT);
}

// Each scenario's databases are prepared, and its migrations replayed, while the file loads, every scenario at once on
// databases of its own: a replay is about 80 DDL statements, 5 s on an idle MariaDB, so a test replaying its own ran
// out its 10 s limit when the package's files ran at once. Each records what its steps found, and its test asserts it.
const scenarios = {
  async differingDefault() {
    const knex = await restoredAfterEarly();
    await migrate(knex);
    return { tables: await collations(knex), hasKey: await hasSecondFactorKey(knex), recorded: await recorded(knex) };
  },
  async halfMigrated() {
    const knex = await restoredAfterEarly();
    const refusal = await rejectionOf(migrateReleased(knex, RELEASED));
    const left = { recorded: await recorded(knex), tables: await collations(knex), hasKey: await hasSecondFactorKey(knex),
      secondFactors: Number((await knex("auth_local_second_factors").count({ rows: "*" }))[0].rows) };
    await knex("auth_local_users").insert(account);
    await knex("auth_local_used_passes").insert(usedPass);

    await migrate(knex);

    return { refusal, left, tables: await collations(knex), hasKey: await hasSecondFactorKey(knex),
      usedPasses: await knex("auth_local_used_passes").select("id"),
      hasSecondFactorAt: await knex.schema.hasColumn("auth_local_sessions", "second_factor_at"), recorded: await recorded(knex) };
  },
  async completedHalfMigrated() {
    const knex = await restoredAfterEarly();
    const refusal = await rejectionOf(migrateReleased(knex, RELEASED));
    // A second try of the released migrations finds the table and records it, without its key.
    await migrateReleased(knex, RELEASED);
    const completed = { recorded: await recorded(knex), secondFactorsCollation: (await collations(knex)).auth_local_second_factors,
      hasKey: await hasSecondFactorKey(knex) };
    await knex("auth_local_users").insert(account);
    await knex("auth_local_used_passes").insert(usedPass);
    await knex("auth_local_second_factors").insert({ user_id: account.id, secret_sealed: "sealed", last_used_step: 0,
      recovery_code_hashes: "", failures: 0, created_at: "2026-11-01 08:00:00", updated_at: "2026-11-01 08:00:00" });

    await migrate(knex);

    return { refusal, completed, tables: await collations(knex), hasKey: await hasSecondFactorKey(knex),
      secondFactorUsers: await knex("auth_local_second_factors").pluck("user_id"),
      usedPasses: await knex("auth_local_used_passes").pluck("id") };
  },
  async matchingDefault() {
    const [{ knex: migrated }, { knex: fresh }] = await Promise.all([openDatabase(TABLES_COLLATION), openDatabase(TABLES_COLLATION)]);
    // The new database migrates while the other replays the released migrations: neither reads the other.
    const [replayed] = await Promise.all([
      (async () => {
        await migrateReleased(migrated, RELEASED);
        const released = await schemaOf(migrated);
        await migrate(migrated);
        return { released, migrated: await schemaOf(migrated), recorded: await recorded(migrated) };
      })(),
      migrate(fresh)
    ]);
    return { ...replayed, fresh: await schemaOf(fresh) };
  }
};
const outcomes = Object.fromEntries(Object.keys(scenarios).map((name) => {
  const outcome = scenarios[name]();
  preparations.push(outcome);
  return [name, outcome];
}));
// Every preparation settles before the file registers its first test: node:test ends the file's tests, and runs its
// after hooks, once those registered so far have run. One that failed fails its own test with its error.
await Promise.allSettled(preparations);

test("each companion sorts just before the released migration it runs, as Knex sorts a directory's files", () => {
  const files = readdirSync(MIGRATIONS).filter((file) => file.endsWith(".cjs")).sort();
  for (const file of files.filter((name) => name.endsWith("-collation.cjs"))) {
    assert.equal(files[files.indexOf(file) + 1], file.replace("-collation.cjs", ".cjs"), file);
  }
  assert.deepEqual(files.filter((file) => file.endsWith("-collation.cjs")).map((file) => file.replace("-collation.cjs", "")), [
    "auth_local_db_initial",
    "auth_local_db_oauth",
    "auth_local_db_protection",
    "auth_local_db_used_passes",
    "auth_local_db_users_second_factors"
  ], "every released migration that creates a table has its companion");
});

/** Asserts the migrate the released files ran was refused for auth_local_second_factors' key. */
function assertRefusedKey(refusal) {
  assert.ok(refusal instanceof Error, "the released migrations are refused");
  assert.match(String(refusal), /errno: 150|incorrectly formed/u);
}

test("a database whose tables differ from its default creates each new table in its tables' collation", async () => {
  const { tables, hasKey, recorded: names } = await outcomes.differingDefault;

  assert.deepEqual(Object.keys(tables), [
    "auth_local_connection_tickets", "auth_local_identities", "auth_local_oauth_attempts", "auth_local_recovery",
    "auth_local_registrations", "auth_local_second_factors", "auth_local_sessions", "auth_local_sign_in_failures",
    "auth_local_used_passes", "auth_local_users"
  ]);
  for (const [table, collation] of Object.entries(tables)) assert.equal(collation, TABLES_COLLATION, table);
  assert.equal(hasKey, true);
  assert.deepEqual(names, ALL_MIGRATIONS);
});

test("a database the released migrations left half-migrated recovers on the next migrate", async () => {
  const { refusal, left, tables, hasKey, usedPasses, hasSecondFactorAt, recorded: names } = await outcomes.halfMigrated;
  assertRefusedKey(refusal);

  // The state the refused key left, as an app's database measured it, with the migrations released since that
  // sort before the refused one (auth_local_db_sign_in_facts.cjs).
  assert.deepEqual(left.recorded, [
    ...EARLY,
    "auth_local_db_oauth_invitation.cjs",
    "auth_local_db_oauth_setup_code.cjs",
    "auth_local_db_registrations_codes.cjs",
    "auth_local_db_sessions_app_tokens.cjs",
    "auth_local_db_sessions_metadata.cjs",
    "auth_local_db_sign_in_facts.cjs",
    "auth_local_db_sign_in_tickets.cjs",
    "auth_local_db_used_passes.cjs",
    "auth_local_db_users_disabled_message.cjs",
    "auth_local_db_users_email_verified.cjs",
    "auth_local_db_users_first_account.cjs",
    "auth_local_db_users_pending_email.cjs"
  ].sort());
  assert.equal(left.tables.auth_local_used_passes, OTHER_DEFAULT);
  assert.equal(left.tables.auth_local_second_factors, OTHER_DEFAULT);
  assert.equal(left.hasKey, false);
  assert.equal(left.secondFactors, 0);

  for (const [table, collation] of Object.entries(tables)) assert.equal(collation, TABLES_COLLATION, table);
  assert.equal(hasKey, true, "the empty, unrecorded table is replaced with its key");
  assert.deepEqual(usedPasses, [{ id: usedPass.id }], "the converted table keeps its row");
  assert.equal(hasSecondFactorAt, true);
  assert.deepEqual(names, ALL_MIGRATIONS);
});

test("a half-migrated database the released migrations then completed gets its tables converted and its key", async () => {
  const { refusal, completed, tables, hasKey, secondFactorUsers, usedPasses } = await outcomes.completedHalfMigrated;
  assertRefusedKey(refusal);
  assert.deepEqual(completed.recorded, RELEASED);
  assert.equal(completed.secondFactorsCollation, OTHER_DEFAULT);
  assert.equal(completed.hasKey, false);

  for (const [table, collation] of Object.entries(tables)) assert.equal(collation, TABLES_COLLATION, table);
  assert.equal(hasKey, true);
  assert.deepEqual(secondFactorUsers, [account.id]);
  assert.deepEqual(usedPasses, [usedPass.id]);
});

test("a database whose tables match its default sees no change, and a new one gets the released schema", async () => {
  const { released, migrated, recorded: names, fresh } = await outcomes.matchingDefault;

  assert.deepEqual(migrated, released);
  assert.deepEqual(names, ALL_MIGRATIONS);
  assert.deepEqual(fresh, released, "the companions change nothing on a new database");
});
