// A test database's copies go when they are no longer used, so a run leaves only the designated database and its
// snapshot on the server (a workspace is meant to fit in about 10 GB, and every copy is the schema's full size): the
// numbered copies one per file or worker at once and the spares (`<name>_1`, `_2`, ...), and the lettered copies tests
// claim (`<name>_a` to `<name>_z`). Never the designated database `<name>`, nor the snapshot (MySQL's and MariaDB's
// `<name>_0`, PostgreSQL's `<name>_snapshot`), which saves the next run replaying every migration.
//
// prepareTestDatabases() drops the copies an earlier run left before it makes its own (a run killed with SIGKILL, or on
// a machine that went down, never reached its end); a `jskit test --databases` run does so holding its run lock
// (testDatabaseRunLock.js). testDatabaseRun()'s cleanup() drops the run's copies however the run ended, and a browser
// run's launcher (jskit-catalog's browser-test-servers.mjs) drops its workers' once its servers have stopped. A copy a
// session is connected to is kept (another process still uses it), and no other name is ever dropped, so the
// databases of another test database name, another session's included, are never touched.
import { loadKnexFactory } from "./knexFactory.js";
import { POSTGRES_MAINTENANCE_DATABASE } from "./testDatabaseSnapshots.js";

// PostgreSQL's object_in_use: DROP DATABASE refuses a database another session is connected to.
const POSTGRES_OBJECT_IN_USE = "55006";
// How long a drop on MySQL or MariaDB waits for a session's metadata lock before it gives up (ER_LOCK_WAIT_TIMEOUT).
const MYSQL_LOCK_WAIT_SECONDS = 5;
// The drops prepareTestDatabases() owes the process for each test database name it prepared. A browser run's launcher
// loads the app's own copy of this package through the app's prepare module, so it finds them under this global key.
const PREPARED_DROPS = Symbol.for("@jskit-ai/database-runtime/testDatabaseCopyDrops");
const DIALECT = Object.freeze({
  // Every database on the server, and the client sessions connected to one.
  pg: {
    connection: { database: POSTGRES_MAINTENANCE_DATABASE },
    databases: async (knex) => (await knex.raw("SELECT datname AS name FROM pg_database")).rows.map(({ name }) => name),
    sessions: async (knex, database) =>
      (await knex.raw("SELECT pid FROM pg_stat_activity WHERE datname = ? AND backend_type = 'client backend'", [database])).rows,
    // A lettered copy a test claimed (claimTestDatabaseCopy(): an advisory lock named after it) before connecting.
    // A one-key lock is listed by its high and low 32 bits (classid, objid), with objsubid 1.
    claimed: async (knex, database) => (await knex.raw("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted " +
      "AND objsubid = 1 AND ((classid::bigint << 32) | objid::bigint) = hashtext(?)::bigint", [database])).rows.length > 0
  },
  // The databases the user has a privilege on, and the sessions it sees (its own, unless it has PROCESS).
  mysql2: {
    connection: { database: undefined },
    databases: async (knex) => (await knex.raw("SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA"))[0]
      .map(({ name }) => name),
    sessions: async (knex, database) => (await knex.raw("SELECT ID FROM information_schema.PROCESSLIST WHERE DB = ?", [database]))[0],
    // A lettered copy a test claimed (claimLetteredCopy(): GET_LOCK named after it) before connecting.
    claimed: async (knex, database) => (await knex.raw("SELECT IS_USED_LOCK(?) AS id", [database]))[0][0].id !== null
  }
});

const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/**
 * Whether `database` is one of `name`'s copies: `<name>_1` and up, or `<name>_a` to `<name>_z`. Never `name` itself,
 * `<name>_0` or `<name>_snapshot`, and never another name's database.
 * @param {string} name
 * @param {string} database
 */
function isTestDatabaseCopy(name, database) {
  return new RegExp(`^${escaped(name)}_(?:[1-9][0-9]*|[a-z])$`, "iu").test(database);
}

/**
 * Drops every copy of the test database `name` on the server (isTestDatabaseCopy()) that no session is connected to.
 * It answers what it did, for the run's report, or "" when there was none, and never throws: a copy it kept is named
 * with the reason.
 * @param {{ client: string, connection: object, pool?: object }} knexConfig
 * @param {string} name
 * @returns {Promise<string>}
 */
async function dropTestDatabaseCopies(knexConfig, name) {
  const dialect = DIALECT[knexConfig.client];
  const kept = [];
  let dropped = 0;
  let knex;
  try {
    knex = loadKnexFactory()({ ...knexConfig, connection: { ...knexConfig.connection, ...dialect.connection },
      pool: { min: 0, max: 1 } });
    if (knexConfig.client === "mysql2") await knex.raw(`SET SESSION lock_wait_timeout = ${MYSQL_LOCK_WAIT_SECONDS}`);
    for (const copy of (await dialect.databases(knex)).filter((database) => isTestDatabaseCopy(name, database)).sort()) {
      try {
        if ((await dialect.sessions(knex, copy)).length > 0 || await dialect.claimed(knex, copy)) {
          kept.push(`${copy}, which a session is connected to`);
          continue;
        }
        await knex.raw("DROP DATABASE IF EXISTS ??", [copy]);
        dropped += 1;
      } catch (error) {
        kept.push(error.code === POSTGRES_OBJECT_IN_USE ? `${copy}, which a session is connected to` : `${copy} (${error.code || error.message})`);
      }
    }
  } catch (error) {
    return `could not drop the copies of ${name}: ${error.code || error.message}`;
  } finally {
    await knex?.destroy();
  }
  if (dropped + kept.length === 0) return "";
  return `dropped ${dropped} test database copy(ies) of ${name}${kept.length ? `; kept ${kept.join("; ")}` : ""}`;
}

/** Remembers, for this process, that `name`'s copies are to be dropped when it stops (dropPreparedTestDatabaseCopies()). */
function rememberTestDatabaseCopies(knexConfig, name) {
  globalThis[PREPARED_DROPS] ??= new Map();
  globalThis[PREPARED_DROPS].set(name, () => dropTestDatabaseCopies(knexConfig, name));
}

/**
 * Drops the copies of every test database name prepareTestDatabases() prepared in this process, and forgets them.
 * Answers what each drop did.
 * @returns {Promise<string[]>}
 */
async function dropPreparedTestDatabaseCopies() {
  const drops = [...(globalThis[PREPARED_DROPS]?.values() ?? [])];
  globalThis[PREPARED_DROPS]?.clear();
  return (await Promise.all(drops.map((drop) => drop()))).filter(Boolean);
}

export { PREPARED_DROPS, dropPreparedTestDatabaseCopies, dropTestDatabaseCopies, isTestDatabaseCopy, rememberTestDatabaseCopies };
