// readable-check: allow no-direct-knex - infrastructure: the realtime_deliveries table is a short-lived queue between servers, read by id ranges a table resource does not express, and woken by PostgreSQL's LISTEN on a connection of its own

import { createHash, randomUUID } from "node:crypto";

const DELIVERIES_TABLE = "realtime_deliveries";
// PostgreSQL's notification channel: a channel is the whole database's, so each schema's table has its own (its
// schema's hash after WAKE_CHANNEL), and servers of another application, or another test, in another schema of the same
// database never wake this one. Servers before @jskit-ai/realtime 0.2.93 (JSKIT 0.2.184) notify and listen on
// WAKE_CHANNEL alone, with no payload; while they may still run beside newer ones in a rolling deploy, a server also
// notifies WAKE_CHANNEL, with its schema's hash as the payload, and listens on it, woken there only by an empty payload
// (an older server's), since a newer server of its schema also notifies its own channel. Drop WAKE_CHANNEL in a later release, once no older server can be running.
const WAKE_CHANNEL = "jskit_realtime_deliveries";

/**
 * The hash of `schema` that names its channel and marks its notifications on WAKE_CHANNEL; "" when it is unknown.
 * @param {string} schema
 */
function schemaKey(schema) {
  return schema ? createHash("sha256").update(schema).digest("hex").slice(0, 16) : "";
}
// The server's timer. MySQL, MariaDB and SQLite read the events published since the last read on each. On PostgreSQL,
// where a NOTIFY wakes the server at once, it reads only while an id a later one passed is still awaited, and
// otherwise sends nothing: a notification to a listening connection is not lost, and the next read by id catches up.
const POLL_MS = 500;
// While PostgreSQL's LISTEN fails, how often the server tries it again, reading the events on each try meanwhile.
const LISTEN_RETRY_MS = 5_000;
// A server whose database did not answer at start tries its first read again this often (realtimeFanout's start).
const BEGIN_RETRY_MS = 5_000;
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
 * Whether `error` says the database answered without the realtime_deliveries table (MySQL, PostgreSQL, SQLite), so
 * that only running the migrations helps: every other failure of the first read is a database that does not answer yet.
 */
function deliveriesTableMissing(error) {
  return ["ER_NO_SUCH_TABLE", "42P01"].includes(error?.code) || /no such table/iu.test(String(error?.message || ""));
}

const TABLE_MISSING_MESSAGE = "Realtime delivers events to the other servers through the realtime_deliveries table, " +
  "which this database does not have: run the application's migrations (npm run db:migrate).";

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
  let key = "";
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
  /** Set once stop() is called: a publish after it writes nothing, since the database closes after realtime stops. */
  let closed = false;
  /** @type {Set<Promise<void>>} The publishes in flight, which stop() waits for. */
  const publishing = new Set();
  /** Whether the first read has succeeded: until then the timer only tries it again, every BEGIN_RETRY_MS. */
  let begun = false;
  let lastBeganAt = 0;
  /** @type {Promise<void> | null} */
  let beginning = null;
  let toldMissing = false;

  async function prune(at) {
    try {
      await knex(DELIVERIES_TABLE).where("created_at", "<", at - RETENTION_MS).delete();
    } catch (error) {
      logger.warn({ error }, "Realtime could not delete its old events; a publish 30 seconds later tries again.");
    }
  }

  /**
   * Writes the event for the other servers; once the server is stopping, does nothing: its database is about to
   * close, and a statement asking the closing pool for a connection would hold the process for the pool's timeout.
   * @param {DeliveryEnvelope} envelope
   */
  async function publish(envelope) {
    if (closed) return;
    const writing = write(envelope);
    publishing.add(writing);
    try {
      await writing;
    } finally {
      publishing.delete(writing);
    }
  }

  /** @param {DeliveryEnvelope} envelope */
  async function write(envelope) {
    const at = now();
    await knex(DELIVERIES_TABLE).insert({ origin, envelope: JSON.stringify(envelope), created_at: at });
    // Its schema's channel, and the shared one older servers listen on, marked with its schema.
    if (postgres) await knex.raw("select pg_notify(?, ''), pg_notify(?, ?)", [channel, WAKE_CHANNEL, key]);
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
      connection.on("notification", (message) => {
        lastHeardAt = now();
        // On the shared channel only an older server's NOTIFY (no payload) wakes it: a newer server names its schema
        // there, and one of this schema has also notified this schema's own channel.
        if (message?.channel === WAKE_CHANNEL && channel !== WAKE_CHANNEL && message.payload) return;
        wake();
      });
      connection.on("error", (error) => {
        logger.warn({ error }, "Realtime's PostgreSQL LISTEN connection failed; it listens again.");
        dropListener(connection);
      });
      connection.on("end", () => dropListener(connection));
      await connection.query(`LISTEN ${channel}`);
      if (channel !== WAKE_CHANNEL) await connection.query(`LISTEN ${WAKE_CHANNEL}`);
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
    if (!begun) {
      beginAgain();
      return;
    }
    if (!postgres) {
      wake();
      return;
    }
    if (ticking) return;
    ticking = tickPostgres().finally(() => { ticking = null; });
  }

  /** The first read: the newest stored id, and on PostgreSQL the schema's channel and its LISTEN. */
  async function begin() {
    lastBeganAt = now();
    const latest = await knex(DELIVERIES_TABLE).max({ id: "id" }).first();
    lastId = Number(latest?.id) || 0;
    if (postgres) {
      // The schema the table's statements resolve to, as every server sharing it sees it.
      const resolved = await knex.raw("select current_schema() as schema");
      key = schemaKey(String(resolved?.rows?.[0]?.schema || ""));
      channel = key ? `${WAKE_CHANNEL}_${key}` : WAKE_CHANNEL;
      await listen();
      // What was published between reading the newest id and the LISTEN.
      wake();
    }
    begun = true;
  }

  /** The timer's try at the first read, after a start whose database did not answer. */
  function beginAgain() {
    if (beginning || now() - lastBeganAt < BEGIN_RETRY_MS) return;
    beginning = begin().then(() => {
      logger.info("Realtime reaches the database: it delivers the other servers' events again.");
    }, (error) => {
      if (deliveriesTableMissing(error) && !toldMissing) {
        toldMissing = true;
        logger.error({ error }, TABLE_MISSING_MESSAGE);
      }
    }).finally(() => { beginning = null; });
  }

  /**
   * Starts after the last event stored now, and hands each later event of another server to `receiveEnvelope`. A
   * database without the realtime_deliveries table refuses the start (TABLE_MISSING_MESSAGE). One that does not answer
   * does not: the server starts, its app's own health check reports the database down, and the first read is tried
   * again every BEGIN_RETRY_MS, so the other servers' events reach it once the database answers.
   * @param {(envelope: DeliveryEnvelope) => Promise<void>} receiveEnvelope
   */
  async function start(receiveEnvelope) {
    receive = receiveEnvelope;
    stopped = false;
    closed = false;
    try {
      await begin();
    } catch (error) {
      if (deliveriesTableMissing(error)) throw new Error(TABLE_MISSING_MESSAGE, { cause: error });
      logger.warn({ error }, "Realtime could not read its realtime_deliveries table because the database did not " +
        `answer (${error?.message || error}). The server starts anyway, without the other servers' realtime events, ` +
        `and tries again every ${BEGIN_RETRY_MS / 1000} seconds until the database answers.`);
    }
    timer = setInterval(tick, POLL_MS);
    timer.unref();
  }

  async function stop() {
    stopped = true;
    closed = true;
    clearInterval(timer);
    // A failed publish has already failed its caller.
    await Promise.allSettled(publishing);
    await ticking;
    // A check in flight ends within its timeout, and a connection that failed it is not sent UNLISTEN.
    await checking;
    await reading;
    await pruning;
    await beginning;
    if (listener) {
      const connection = listener;
      listener = null;
      try {
        await connection.query("UNLISTEN *");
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
