// The lock a run holds on its test databases from before it prepares them until it ends: a `jskit test --databases` run
// (testDatabaseRun()) and the migration history proof (proveMigrationHistory()), both in testDatabases.js. It is the
// database server's, so it holds across processes, checkouts and sessions: two sessions of one project on one server
// share the test databases' names, and one session's restore replaced tables under the other's preparation and tests
// (which failed on "SHOW CREATE TABLE `templates` - Table <name>_test.templates does not exist"). A second run waits for
// the first to end, up to a minute, then refuses, naming the session that holds the lock. MySQL and MariaDB hold a named
// lock (GET_LOCK), PostgreSQL an advisory lock on the maintenance database (its advisory locks are each database's own),
// each on a session of the run's own. Once taken, that session never keeps the process running by itself, as the
// run's background restorer does not (testDatabaseClaims.js): a run that ends without its cleanup, however it ends,
// gives the lock up with its process, whose session the server ends.
import { createHash } from "node:crypto";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { loadKnexFactory } from "./knexFactory.js";
import { POSTGRES_MAINTENANCE_DATABASE } from "./testDatabaseSnapshots.js";

// How long a run waits for another run on its test databases to end.
const RUN_LOCK_WAIT_MS = 60_000;

const LOCKS = Object.freeze({
  mysql2: {
    // Connected to no database: a named lock is the server's.
    connection: () => ({ database: undefined }),
    take: async (on, name) => Number((await on("SELECT GET_LOCK(?, 0) AS locked", [name]))[0][0].locked) === 1,
    async holder(on, name) {
      const [[{ id }]] = await on("SELECT IS_USED_LOCK(?) AS id", [name]);
      if (id === null) return "";
      const [[seen]] = await on("SELECT HOST AS host, TIME AS seconds FROM information_schema.PROCESSLIST WHERE ID = ?", [id]);
      return `database connection ${id}${seen ? ` from ${seen.host}, holding them for ${seen.seconds}s` : ""}`;
    },
    release: (on, name) => on("SELECT RELEASE_LOCK(?)", [name])
  },
  pg: {
    // The session's name, which a run that waits for it reads.
    connection: (label) => ({ database: POSTGRES_MAINTENANCE_DATABASE, application_name: label }),
    take: async (on, name) =>
      (await on("SELECT pg_try_advisory_lock(hashtext('jskit-test-run'), hashtext(?)) AS locked", [name])).rows[0].locked,
    async holder(on, name) {
      // An advisory lock's two keys are its classid and objid, as unsigned numbers.
      const { rows: [seen] } = await on("SELECT a.pid, a.application_name AS label, a.client_addr AS address, " +
        "EXTRACT(EPOCH FROM now() - a.backend_start)::int AS seconds FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid " +
        "WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 2 AND l.database = " +
        "(SELECT oid FROM pg_database WHERE datname = current_database()) AND l.classid::bigint = " +
        "hashtext('jskit-test-run')::bigint & 4294967295 AND l.objid::bigint = hashtext(?)::bigint & 4294967295", [name]);
      if (!seen) return "";
      return `PostgreSQL session ${seen.pid} (${seen.label || "unnamed"}) from ${seen.address ?? "a local socket"}, ` +
        `connected for ${seen.seconds}s`;
    },
    release: (on, name) => on("SELECT pg_advisory_unlock(hashtext('jskit-test-run'), hashtext(?))", [name])
  }
});

/**
 * Takes the run lock on `database`, the run's designated test database, and so on its copies and snapshot database:
 * waits for another run holding it to end, up to `waitMs`, then refuses, naming that run's session. Answers how long it
 * waited, and how to release it, which the run does as it ends.
 * @param {{ client: string, connection: object, pool?: object }} knexConfig
 * @param {string} database
 * @param {{ waitMs?: number }} [options]
 * @returns {Promise<{ waitedMs: number, release: () => Promise<void> }>}
 */
async function holdTestDatabases(knexConfig, database, { waitMs = RUN_LOCK_WAIT_MS } = {}) {
  const lock = LOCKS[knexConfig.client];
  // Within MariaDB's 64 characters, and apart from a restore's lock (withRestoreLock()) and a copy's claim.
  const name = `jskit-test-run:${createHash("sha1").update(database).digest("hex")}`;
  const label = `jskit test, process ${process.pid} on ${os.hostname()}`;
  const knex = loadKnexFactory()({ ...knexConfig, pool: { ...knexConfig.pool, min: 0, max: 1 },
    connection: { ...knexConfig.connection, ...lock.connection(label) } });
  let session;
  const on = (sql, bindings) => knex.raw(sql, bindings).connection(session);
  const started = Date.now();
  try {
    // Outside the pool, whose reaping interval would keep the process running while the session is out.
    session = await knex.client.acquireRawConnection();
    for (;;) {
      if (await lock.take(on, name)) break;
      const holder = Date.now() - started >= waitMs ? await lock.holder(on, name) : "";
      if (holder) {
        throw new Error(`Another test run holds ${database} and its copies: ${holder}. This run waited ` +
          `${Math.round(waitMs / 1000)}s for it to end. Two runs at once on the same test databases restore each other's ` +
          "tables under their tests: let that run end, or give this checkout a TEST_DB_NAME of its own.");
      }
      await delay(250);
    }
  } catch (error) {
    try {
      if (session) await knex.client.destroyRawConnection(session);
    } finally {
      await knex.destroy();
    }
    throw error;
  }
  const stream = session.stream ?? session.connection?.stream;
  stream?.unref();
  let released = false;
  return {
    waitedMs: Date.now() - started,
    async release() {
      if (released) return;
      released = true;
      // Held by the process again while it releases, so the process ends after the release, not during it.
      stream?.ref();
      try {
        await lock.release(on, name);
      } finally {
        await knex.client.destroyRawConnection(session);
        await knex.destroy();
      }
    }
  };
}

/**
 * Runs `work` holding the run lock on `database`, released when it ends, however it ends.
 * @template T
 * @param {() => Promise<T>} work
 * @returns {Promise<T>}
 */
async function whileHeld(knexConfig, database, waitMs, work) {
  const held = await holdTestDatabases(knexConfig, database, { waitMs });
  try {
    return await work();
  } finally {
    await held.release();
  }
}

/**
 * Starts a run with `start(waitedMs)` holding the run lock on `database`: the run's cleanup() releases it, after its
 * own, and so does a start that fails.
 * @template {{ cleanup: () => unknown }} T
 * @param {(waitedMs: number) => Promise<T>} start
 * @returns {Promise<T>}
 */
async function holdingRun(knexConfig, database, waitMs, start) {
  const held = await holdTestDatabases(knexConfig, database, { waitMs });
  let run;
  try {
    run = await start(held.waitedMs);
  } catch (error) {
    await held.release();
    throw error;
  }
  return {
    ...run,
    async cleanup() {
      try {
        return await run.cleanup();
      } finally {
        await held.release();
      }
    }
  };
}

export { RUN_LOCK_WAIT_MS, holdTestDatabases, holdingRun, whileHeld };
