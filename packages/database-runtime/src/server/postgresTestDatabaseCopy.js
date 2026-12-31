// claimTestDatabaseCopy() on PostgreSQL (testDatabases.js): another database holding a `jskit test --databases` run's
// snapshot, one of the run's designated database's 26 lettered copies, `<name>_a` to `_z`, claimed with an advisory
// lock named after the copy, held by a session of its own on the maintenance database for as long as the test runs.
import { setTimeout as delay } from "node:timers/promises";
import { letteredCopies } from "./mysqlPackageTestDatabase.js";
import { POSTGRES_MAINTENANCE_DATABASE } from "./testDatabaseSnapshots.js";

// How long a claim of a lettered copy waits for one to come free.
const COPY_CLAIM_TIMEOUT_MS = 60_000;

/**
 * The first lettered copy of `base` whose advisory lock no other session holds, the lock held by a session of its own
 * on the maintenance database for as long as the test runs, recreated from the snapshot database (`restore`), or
 * created empty. The test's teardown destroys the copy's Knex and gives up the claim, and leaves the copy for the run's
 * end, which drops it. A claim takes a copy that does not exist before one a teardown left, since dropping a database
 * waits on PostgreSQL's checkpoint, which under load outlasts a test's bound: it drops a left copy only when every free
 * one was left, so a run keeps at most its 26 copies until its end.
 * @param {{ after(cleanup: () => unknown): unknown }} context The test's context (node:test's `t`).
 * @param {{ knexFactory: Function, connection: object, pool: object, restore: (database: string) => Promise<unknown>,
 *   base: string, empty: boolean }} options The Knex factory, the run's PostgreSQL connection settings, the copy's
 *   pool, how a copy is restored from the run's snapshot, the run's designated database, and whether the copy stays
 *   empty.
 * @returns {Promise<{ database: string, knex: import("knex").Knex }>}
 */
async function claimPostgresCopy(context, { knexFactory, connection, pool, restore, base, empty }) {
  const admin = knexFactory({ client: "pg", connection: { ...connection, database: POSTGRES_MAINTENANCE_DATABASE },
    pool: { min: 0, max: 1 } });
  let session;
  const on = (sql, bindings = []) => admin.raw(sql, bindings).connection(session);
  const giveUp = async () => {
    try {
      if (session) await admin.client.releaseConnection(session);
    } finally {
      await admin.destroy();
    }
  };
  let database = "";
  try {
    session = await admin.client.acquireConnection();
    const names = letteredCopies(base);
    for (const deadline = Date.now() + COPY_CLAIM_TIMEOUT_MS; !database; await delay(250)) {
      const { rows } = await on("SELECT datname FROM pg_database WHERE datname::text = ANY(?::text[])", [names]);
      const left = new Set(rows.map(({ datname }) => datname));
      for (const name of [...names.filter((each) => !left.has(each)), ...names.filter((each) => left.has(each))]) {
        const { rows: [{ claimed }] } = await on("SELECT pg_try_advisory_lock(hashtext(?)) AS claimed", [name]);
        if (claimed) {
          database = name;
          break;
        }
      }
      if (!database && Date.now() >= deadline) {
        throw new Error(`All 26 lettered copies of ${base} are held by other tests, and none came free within ` +
          `${COPY_CLAIM_TIMEOUT_MS / 1000}s: let some finish, or run fewer at once.`);
      }
    }
  } catch (error) {
    await giveUp();
    throw error;
  }
  let knex = null;
  // From here the test's teardown closes the copy's connections and gives up the claim, whatever the test or the
  // restore does. It leaves the copy: a DROP DATABASE waits on PostgreSQL's checkpoint, which under load outlasts an
  // after hook's bound. The run's end drops it (dropTestDatabaseCopies()).
  context.after(async () => {
    try {
      await knex?.destroy();
      await on("SELECT pg_advisory_unlock(hashtext(?))", [database]);
    } finally {
      await giveUp();
    }
  });
  if (empty) {
    await on("DROP DATABASE IF EXISTS ??", [database]);
    await on("CREATE DATABASE ??", [database]);
  } else {
    await restore(database);
  }
  knex = knexFactory({ client: "pg", connection: { ...connection, database }, pool });
  return { database, knex };
}

export { claimPostgresCopy };
