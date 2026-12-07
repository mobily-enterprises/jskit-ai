// readable-check: allow no-direct-knex - infrastructure: the realtime_deliveries table is a short-lived queue between servers, read by id ranges a table resource does not express, and woken by PostgreSQL's LISTEN on a connection of its own

import { createHash, randomUUID } from "node:crypto";

const DELIVERIES_TABLE = "realtime_deliveries";
// PostgreSQL's notification channel: a channel is the whole database's, so each schema's table has its own (wakeChannel),
// and servers of another application, or another test, in another schema of the same database never wake this one.
const WAKE_CHANNEL = "jskit_realtime_deliveries";

/**
 * The channel of the realtime_deliveries table in `schema`: its servers wake only each other.
 * @param {string} schema
 */
function wakeChannel(schema) {
  return schema ? `${WAKE_CHANNEL}_${createHash("sha256").update(schema).digest("hex").slice(0, 16)}` : WAKE_CHANNEL;
}
// The server's timer. MySQL, MariaDB and SQLite read the events published since the last read on each. On PostgreSQL,
// where a NOTIFY wakes the server at once, it reads only while an id a later one passed is still awaited, and
// otherwise sends nothing: a notification to a listening connection is not lost, and the next read by id catches up.
const POLL_MS = 500;
// While PostgreSQL's LISTEN fails, how often the server tries it again, reading the events on each try meanwhile.
const LISTEN_RETRY_MS = 5_000;
// A listening connection that has heard nothing for this long is asked whether an event newer than the last one read
// exists: a connection that died silently is replaced instead of waiting unheard (one that gets no answer within the
// timeout is ended), and an event whose NOTIFY never went out (its publisher stopped between its insert and its
// notify) is read, in the same one statement a minute.
const LISTENER_CHECK_MS = 60_000;
const LISTENER_CHECK_TIMEOUT_MS = 10_000;
const PAGE_SIZE = 200;
// An id taken by an insert that has not committed yet is read for this long after a later id was read, then given up:
// a publish's insert commits on its own, within milliseconds, unless it failed.
const LATE_COMMIT_MS = 10_000;
// Events are kept two minutes, longer than any server takes to read them, and deleted by the created_at index when a
// server publishes, at most once every PRUNE_EVERY_MS: a database nobody publishes to gains no rows to delete.
const RETENTION_MS = 120_000;
const PRUNE_EVERY_MS = 30_000;

/** @typedef {import("./types.js").DeliveryEnvelope} DeliveryEnvelope */

/**
 * Realtime events between the servers that share the application's database, for a deployment without Redis. A
 * server writes each event it publishes to realtime_deliveries and every other server reads it and delivers it to its
 * own sockets, checking each as it checks its own publishes. Each server reads only the events after the last id it
 * read, a page at a time, so a read costs the events it reads, never the stored history, and starts after the last
 * event stored when it started. An id that a later one passed before it committed is read again until it commits, or
 * LATE_COMMIT_MS later; each event is handed over once. A server skips its own events, which it delivered as it
 * published them. PostgreSQL wakes the servers with NOTIFY, and a server reads after each LISTEN; MySQL, MariaDB and
 * SQLite read every POLL_MS. A publish deletes the events older than RETENTION_MS, at most once every PRUNE_EVERY_MS.
 * @param {object} dependencies
 * @param {import("@jskit-ai/database-runtime/server/types").RuntimeDatabase} dependencies.database The application's
 *   database (`runtime.database`).
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 * @param {() => number} [dependencies.now]
 */
function createDatabaseFanout({ database, logger, now = () => Date.now() }) {
  const { knex } = database;
  const origin = randomUUID();
  const postgres = knex.client.config.client === "pg";
  /** @type {(envelope: DeliveryEnvelope) => Promise<void>} */
  let receive = async () => {};
  let lastId = 0;
  let channel = WAKE_CHANNEL;
  /** Ids a later id passed before they committed: inclusive ranges, each with when it was noticed. */
  let lateRanges = [];
  let lastPrunedAt = 0;
  let timer = null;
  /** @type {Promise<void> | null} */
  let ticking = null;
  /** @type {Promise<void> | null} */
  let reading = null;
  let readAgain = false;
  let failing = false;
  let stopped = true;
  /** PostgreSQL's listening connection, taken from the pool for as long as the server runs. */
  let listener = null;
  let lastListenedAt = 0;
  /** When the listening connection last showed it was alive: its LISTEN, a notification or an answered check. */
  let lastHeardAt = 0;
  /** @type {Promise<void> | null} */
  let checking = null;
  /** @type {Promise<void> | null} */
  let pruning = null;

  async function prune(at) {
    try {
      await knex(DELIVERIES_TABLE).where("created_at", "<", at - RETENTION_MS).delete();
    } catch (error) {
      logger.warn({ error }, "Realtime could not delete its old events; a publish 30 seconds later tries again.");
    }
  }

  /** @param {DeliveryEnvelope} envelope */
  async function publish(envelope) {
    const at = now();
    await knex(DELIVERIES_TABLE).insert({ origin, envelope: JSON.stringify(envelope), created_at: at });
    if (postgres) await knex.raw("select pg_notify(?, '')", [channel]);
    // Beside the publish, not in it: on MySQL and MariaDB the delete can wait on the lock of another server's
    // uncommitted insert.
    if (pruning || at - lastPrunedAt < PRUNE_EVERY_MS) return;
    lastPrunedAt = at;
    pruning = prune(at).finally(() => { pruning = null; });
  }

  async function handOver(row) {
    if (row.origin === origin) return;
    await receive(JSON.parse(row.envelope));
  }

  /** Splits the late range holding `id` around it, now that it has committed and been read. */
  function settleLateId(id) {
    lateRanges = lateRanges.flatMap((range) => (id < range.from || id > range.to
      ? [range]
      : [{ ...range, to: id - 1 }, { ...range, from: id + 1 }].filter(({ from, to }) => from <= to)));
  }

  async function readLateCommits(at) {
    lateRanges = lateRanges.filter((range) => at - range.noticedAt < LATE_COMMIT_MS);
    if (lateRanges.length === 0) return;
    const rows = await knex(DELIVERIES_TABLE)
      .select("id", "origin", "envelope")
      .where((query) => {
        for (const { from, to } of lateRanges) query.orWhereBetween("id", [from, to]);
      })
      .orderBy("id");
    for (const row of rows) {
      settleLateId(Number(row.id));
      await handOver(row);
    }
  }

  async function readNew(at) {
    for (;;) {
      const rows = await knex(DELIVERIES_TABLE)
        .select("id", "origin", "envelope")
        .where("id", ">", lastId)
        .orderBy("id")
        .limit(PAGE_SIZE);
      for (const row of rows) {
        const id = Number(row.id);
        if (id > lastId + 1) lateRanges.push({ from: lastId + 1, to: id - 1, noticedAt: at });
        lastId = id;
        await handOver(row);
      }
      if (rows.length < PAGE_SIZE) return;
    }
  }

  async function readOnce() {
    const at = now();
    await readLateCommits(at);
    await readNew(at);
  }

  /** Reads what was published since the last read; a wake during a read reads again after it. */
  function wake() {
    if (stopped) return;
    if (reading) {
      readAgain = true;
      return;
    }
    reading = (async () => {
      do {
        readAgain = false;
        try {
          await readOnce();
          failing = false;
        } catch (error) {
          // One warning per outage, not one per poll.
          if (!failing) logger.warn({ error }, "Realtime could not read the events of the other servers; it retries.");
          failing = true;
        }
      } while (readAgain && !stopped);
      reading = null;
    })();
  }

  function dropListener(connection) {
    if (listener !== connection) return;
    listener = null;
    knex.client.releaseConnection(connection).catch(() => {});
  }

  async function listen() {
    lastListenedAt = now();
    const connection = await knex.client.acquireConnection();
    try {
      connection.on("notification", () => {
        lastHeardAt = now();
        wake();
      });
      connection.on("error", (error) => {
        logger.warn({ error }, "Realtime's PostgreSQL LISTEN connection failed; it listens again.");
        dropListener(connection);
      });
      connection.on("end", () => dropListener(connection));
      await connection.query(`LISTEN ${channel}`);
      listener = connection;
      lastHeardAt = now();
    } catch (error) {
      await knex.client.releaseConnection(connection);
      throw error;
    }
  }

  /**
   * Asks the listening connection for an event newer than the last one read, and reads when there is one. A
   * connection that fails or does not answer is ended (pg ends a connection with a statement in flight at once) and
   * goes back to the pool, which discards it; the timer then listens again.
   */
  async function checkListener(connection) {
    let timeout = null;
    try {
      await Promise.race([
        connection.query(`SELECT id FROM ${DELIVERIES_TABLE} WHERE id > $1 LIMIT 1`, [lastId]).then((result) => {
          if (result?.rows?.length) wake();
        }),
        new Promise((_resolve, reject) => {
          timeout = setTimeout(() => reject(new Error("The LISTEN connection did not answer its check.")), LISTENER_CHECK_TIMEOUT_MS);
        })
      ]);
      lastHeardAt = now();
      return;
    } catch (error) {
      if (listener !== connection) return;
      logger.warn({ error }, "Realtime's PostgreSQL LISTEN connection failed its check; it listens again.");
    } finally {
      clearTimeout(timeout);
    }
    await connection.end().catch(() => {});
    dropListener(connection);
  }

  /** PostgreSQL's timer: listens again after a lost connection, reads awaited ids, and checks a quiet connection. */
  async function tickPostgres() {
    const at = now();
    if (!listener) {
      if (at - lastListenedAt < LISTEN_RETRY_MS) return;
      try {
        await listen();
      } catch (error) {
        logger.warn({ error }, "Realtime could not LISTEN on PostgreSQL; it reads every 5 seconds meanwhile.");
      }
      // What was published while the server was not listening.
      wake();
      return;
    }
    if (lateRanges.length > 0) wake();
    if (!checking && at - lastHeardAt >= LISTENER_CHECK_MS) {
      lastHeardAt = at;
      const connection = listener;
      checking = checkListener(connection).finally(() => { checking = null; });
    }
  }

  function tick() {
    if (stopped) return;
    if (!postgres) {
      wake();
      return;
    }
    if (ticking) return;
    ticking = tickPostgres().finally(() => { ticking = null; });
  }

  /**
   * Starts after the last event stored now, and hands each later event of another server to `receiveEnvelope`.
   * @param {(envelope: DeliveryEnvelope) => Promise<void>} receiveEnvelope
   */
  async function start(receiveEnvelope) {
    const latest = await knex(DELIVERIES_TABLE).max({ id: "id" }).first();
    lastId = Number(latest?.id) || 0;
    receive = receiveEnvelope;
    stopped = false;
    if (postgres) {
      // The schema the table's statements resolve to, as every server sharing it sees it.
      const resolved = await knex.raw("select current_schema() as schema");
      channel = wakeChannel(String(resolved?.rows?.[0]?.schema || ""));
      await listen();
      // What was published between reading the newest id and the LISTEN.
      wake();
    }
    timer = setInterval(tick, POLL_MS);
    timer.unref();
  }

  async function stop() {
    stopped = true;
    clearInterval(timer);
    await ticking;
    // A check in flight ends within its timeout, and a connection that failed it is not sent UNLISTEN.
    await checking;
    await reading;
    await pruning;
    if (listener) {
      const connection = listener;
      listener = null;
      try {
        await connection.query(`UNLISTEN ${channel}`);
      } finally {
        await knex.client.releaseConnection(connection);
      }
    }
  }

  return Object.freeze({
    publish,
    start,
    stop
  });
}

export { createDatabaseFanout };
