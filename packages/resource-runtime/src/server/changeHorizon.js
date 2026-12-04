import { detectDialectFromClient } from "@jskit-ai/database-runtime/shared";
import { UnsupportedDatabaseError } from "./errors.js";

// The scopes a change horizon can take (DB_CHANGE_HORIZON): "server", every open transaction of every database on the
// server, as pg_snapshot_xmin counts them (the default); or "database", only those that may write this database.
const CHANGE_HORIZON_SCOPES = Object.freeze(["server", "database"]);

// The transactions open now in the server's other databases, as 32-bit ids: a backend's own transaction (each holds
// the exclusive lock on its id, which pg_locks names with the backend's process id, and pg_stat_activity names the
// database that process is connected to) and a prepared one (pg_prepared_xacts names its database). Both are visible
// to every role.
const OTHER_DATABASES_OPEN = `
  select array(
    select l.transactionid::text
    from pg_locks l join pg_stat_activity a on a.pid = l.pid
    where l.locktype = 'transactionid' and l.mode = 'ExclusiveLock' and l.granted and a.datname <> current_database()
    union all
    select p.transaction::text from pg_prepared_xacts p where p.database <> current_database()
  ) as xids`;

// The lowest transaction id that may still write this database: the snapshot's running transactions but those of
// other databases, its xmax when none is left, and the reading transaction's own id when it has one (as
// pg_snapshot_xmin counts it).
const DATABASE_HORIZON = `
  select least(
    coalesce((select min(x) from pg_snapshot_xip(snapshot.s) as x where xid(x) <> all(?::xid[])), pg_snapshot_xmax(snapshot.s)),
    coalesce(pg_current_xact_id_if_assigned(), pg_snapshot_xmax(snapshot.s))
  )::text as horizon
  from (select pg_current_snapshot() as s) as snapshot`;

/**
 * The scope DB_CHANGE_HORIZON names, "server" when it is unset; any other value stops the start, naming it.
 * @param {Record<string, unknown>} env
 */
function changeHorizonScopeOf(env) {
  const scope = String(env.DB_CHANGE_HORIZON ?? "").trim() || "server";
  if (!CHANGE_HORIZON_SCOPES.includes(scope)) {
    throw new TypeError(`DB_CHANGE_HORIZON must be ${CHANGE_HORIZON_SCOPES.join(" or ")}; it is "${scope}".`);
  }
  return scope;
}

/**
 * The change horizon on PostgreSQL, as decimal text: every transaction below it that could write this database had
 * finished when it was read. A cursor of what changed starts there: taken before a read, a later read of the rows whose
 * xid8 change stamp is at or above it finds every row a transaction that read could not see wrote, a row whose id was
 * taken before its transaction committed and a changed older row included (see the data-access guide, "What changed
 * since"). It reads no row. MySQL, MariaDB and SQLite have no transaction stamps: it throws UnsupportedDatabaseError
 * there, before anything runs.
 *
 * With scope "server" (the default) it is `pg_snapshot_xmin(pg_current_snapshot())`. Transaction ids are the server's,
 * shared by all its databases, so that waits on every open transaction of every database on the server: on a shared
 * server, another database's long transaction (a DROP DATABASE, a migration, a report) holds every reader's changes
 * back for as long as it runs. With scope "database" (DB_CHANGE_HORIZON=database, for an app on a shared server) it
 * leaves out the transactions it can tell are another database's, since no backend writes a database other than the
 * one it is connected to (dblink and foreign tables connect a backend of their own), and still keeps what makes it
 * safe:
 * - The snapshot S is the one the horizon reads (pg_current_snapshot()). Every id below S's xmax that is not one of S's
 *   running transactions had finished in S, so every later snapshot of the reader, and S itself in a REPEATABLE READ
 *   transaction, sees it committed or aborted. The horizon is at most S's xmax, the reader's own id and every running
 *   id of S that it keeps, so each id below it that could write this database had finished in S.
 * - It leaves a running id of S out only when the id's holder is another database's: a live backend connected to it
 *   (by process id) or a transaction prepared there. Which database a transaction belongs to never changes, so this
 *   holds whenever, and in whichever order, pg_locks, pg_stat_activity and the snapshot are read. An id it can't place
 *   (a transaction that ended or began between the reads, a backend with no database such as autovacuum) is kept: the
 *   horizon is lower, never wrong.
 * - The stamps are top-level ids (pg_current_xact_id()), as S's running list and the locks read are: a
 *   subtransaction's rows carry its top-level transaction's id.
 * The other databases' transactions are read first, in a statement of their own: in READ COMMITTED the snapshot is then
 * later, so any other database's transaction that already held its id is placed. In a transaction, pg_stat_activity
 * keeps the copy it read first until the transaction ends: pg_stat_clear_snapshot() reads it afresh. It costs a read of
 * pg_locks and pg_stat_activity, which grows with the server's open transactions, at each horizon.
 * @param {string} name The resource's name, for the message.
 * @param {import("knex").Knex | import("knex").Knex.Transaction} db The caller's transaction, or the runtime's Knex.
 * @param {"server" | "database"} scope
 * @returns {Promise<string>}
 */
async function readChangeHorizon(name, db, scope) {
  if (detectDialectFromClient(db) !== "postgres") {
    throw new UnsupportedDatabaseError(
      `${name}.changeHorizon()`,
      "reads PostgreSQL's snapshot horizon (pg_snapshot_xmin), which MySQL, MariaDB and SQLite do not have."
    );
  }
  if (scope !== "database") {
    const { rows: [{ horizon }] } = await db.raw("select pg_snapshot_xmin(pg_current_snapshot())::text as horizon");
    return horizon;
  }
  if (db.isTransaction) await db.raw("select pg_stat_clear_snapshot()");
  const { rows: [{ xids }] } = await db.raw(OTHER_DATABASES_OPEN);
  const { rows: [{ horizon }] } = await db.raw(DATABASE_HORIZON, [`{${xids.join(",")}}`]);
  return horizon;
}

export { CHANGE_HORIZON_SCOPES, changeHorizonScopeOf, readChangeHorizon };
