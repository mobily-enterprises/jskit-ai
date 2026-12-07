// readable-check: allow no-direct-knex - infrastructure: the realtime_deliveries table is a short-lived queue between servers, read by id ranges a table resource does not express, and woken by PostgreSQL's LISTEN on a connection of its own

import { randomUUID } from "node:crypto";

const DELIVERIES_TABLE = "realtime_deliveries";
// PostgreSQL's notification channel: one per database, whatever schema the table is in.
const WAKE_CHANNEL = "jskit_realtime_deliveries";
// How often a server reads the events published since the last it read: on PostgreSQL a NOTIFY wakes it at once, so
// the timer only catches a notification its listening connection missed.
const POLL_MS = 500;
const POSTGRES_POLL_MS = 5_000;
const PAGE_SIZE = 200;
// An id taken by an insert that has not committed yet is read for this long after a later id was read, then given up:
// a publish's insert commits on its own, within milliseconds, unless it failed.
const LATE_COMMIT_MS = 10_000;
// Events are kept two minutes, longer than any server takes to read them, and deleted by the created_at index.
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
 * published them. PostgreSQL wakes the servers with NOTIFY; MySQL, MariaDB and SQLite read every POLL_MS.
 * @param {object} dependencies
 * @param {import("@jskit-ai/database-runtime/server/types").RuntimeDatabase} dependencies.database The application's
 *   database (`runtime.database`).
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 * @param {() => number} [dependencies.now]
 */
function createDatabaseFanout({ database, logger, now = Date.now }) {
  const { knex } = database;
  const origin = randomUUID();
  const postgres = knex.client.config.client === "pg";
  /** @type {(envelope: DeliveryEnvelope) => Promise<void>} */
  let receive = async () => {};
  let lastId = 0;
  /** Ids a later id passed before they committed: inclusive ranges, each with when it was noticed. */
  let lateRanges = [];
  let lastPrunedAt = 0;
  let timer = null;
  /** @type {Promise<void> | null} */
  let reading = null;
  let readAgain = false;
  let failing = false;
  let stopped = true;
  /** PostgreSQL's listening connection, taken from the pool for as long as the server runs. */
  let listener = null;

  /** @param {DeliveryEnvelope} envelope */
  async function publish(envelope) {
    await knex(DELIVERIES_TABLE).insert({ origin, envelope: JSON.stringify(envelope), created_at: now() });
    if (postgres) await knex.raw("select pg_notify(?, '')", [WAKE_CHANNEL]);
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

  async function prune(at) {
    if (at - lastPrunedAt < PRUNE_EVERY_MS) return;
    lastPrunedAt = at;
    await knex(DELIVERIES_TABLE).where("created_at", "<", at - RETENTION_MS).delete();
  }

  async function readOnce() {
    const at = now();
    await readLateCommits(at);
    await readNew(at);
    await prune(at);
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
    const connection = await knex.client.acquireConnection();
    try {
      connection.on("notification", wake);
      connection.on("error", (error) => {
        logger.warn({ error }, "Realtime's PostgreSQL LISTEN connection failed; it listens again.");
        dropListener(connection);
      });
      connection.on("end", () => dropListener(connection));
      await connection.query(`LISTEN ${WAKE_CHANNEL}`);
      listener = connection;
    } catch (error) {
      await knex.client.releaseConnection(connection);
      throw error;
    }
  }

  async function tick() {
    if (postgres && !listener) {
      try {
        await listen();
      } catch (error) {
        logger.warn({ error }, "Realtime could not LISTEN on PostgreSQL; it reads on its timer meanwhile.");
      }
    }
    wake();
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
    if (postgres) await listen();
    timer = setInterval(tick, postgres ? POSTGRES_POLL_MS : POLL_MS);
    timer.unref();
  }

  async function stop() {
    stopped = true;
    clearInterval(timer);
    await reading;
    if (listener) {
      const connection = listener;
      listener = null;
      try {
        await connection.query(`UNLISTEN ${WAKE_CHANNEL}`);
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
