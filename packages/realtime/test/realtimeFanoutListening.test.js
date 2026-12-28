import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createPackageTestKnex } from "@jskit-ai/database-runtime/server/testDatabases";
import { createDatabaseFanout } from "../src/server/realtimeFanout.js";
import realtimeDeliveries from "../migrations/realtime_deliveries.cjs";
import { countStatements, elapse } from "./support/fanoutStatements.js";

// When a PostgreSQL server reads realtime_deliveries, without PostgreSQL: the table is SQLite's, and the database's
// pool hands out listening connections that record what they are sent and answer as each test says, as a pg client
// does. The real NOTIFY is proved by crossServerDelivery.postgres.test.js.

// The statement a quiet listening connection is checked with, once a minute.
const CHECK = "SELECT id FROM realtime_deliveries WHERE id > $1 LIMIT 1";

const logger = Object.freeze({ debug() {}, info() {}, warn() {}, error() {} });

const ENVELOPE = Object.freeze({ eventName: "item.changed", payload: {}, targets: { broadcastAllClients: false, rooms: ["user:1"] } });

/** A pg client's listening connection: `answer` decides each statement's outcome, `end()` ends it as pg does. */
function createConnection(answer) {
  const connection = Object.assign(new EventEmitter(), {
    sent: [],
    released: false,
    query(sql) {
      connection.sent.push(sql);
      return answer(sql);
    },
    async end() {
      connection.emit("end");
    }
  });
  return connection;
}

/**
 * A PostgreSQL database for the fan-out over SQLite's table: `answer` answers the listening connections' statements.
 * @param {import("node:test").TestContext} t
 */
async function openPostgresDouble(t, { answer = async () => ({}) } = {}) {
  const sqlite = await createPackageTestKnex(t, { environment: { ...process.env, DB_CLIENT: "" } });
  await realtimeDeliveries.up(sqlite);
  const connections = [];
  const knex = Object.assign((table) => sqlite(table), {
    client: {
      config: { client: "pg" },
      async acquireConnection() {
        const connection = createConnection((sql) => answer(sql, connections.length));
        connections.push(connection);
        return connection;
      },
      async releaseConnection(connection) {
        connection.released = true;
      }
    },
    // pg_notify, the one raw statement a publish sends.
    raw: async () => ({})
  });
  return { knex, sqlite, connections, statements: countStatements(sqlite) };
}

/**
 * Runs `body` with a started server on mocked timers, then stops it and puts the real timers back before the after
 * hooks, so the pool's own interval is cleared for real when the database closes.
 */
async function withServer(t, database, clock, body) {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const received = [];
  const server = createDatabaseFanout({ database: { knex: database.knex }, logger, now: () => clock.at });
  await server.start(async (envelope) => { received.push(envelope); });
  try {
    await database.statements.settled();
    await body({ received });
  } finally {
    await server.stop();
    t.mock.timers.reset();
  }
}

const insertEvent = (sqlite, clock) => sqlite("realtime_deliveries")
  .insert({ origin: "another-server", envelope: JSON.stringify(ENVELOPE), created_at: clock.at });

test("a listening server reads once after its LISTEN, then nothing while idle, and checks its connection once a minute", async (t) => {
  const database = await openPostgresDouble(t);
  const clock = { at: 1_000_000 };
  await withServer(t, database, clock, async () => {
    assert.equal(database.statements.reads(), 2, "the newest id at start, and one read after LISTEN");
    database.statements.reset();

    await elapse(t, clock, database.statements, 60_000);

    assert.equal(database.statements.reads(), 0, "no read of the table while idle");
    assert.equal(database.statements.deletes(), 0, "no delete while nothing is published");
    assert.deepEqual(database.connections.map(({ sent }) => sent), [["LISTEN jskit_realtime_deliveries", CHECK]],
      "one statement a minute on the listening connection");
  });
});

test("a NOTIFY reads at once, and the connection it arrived on needs no check for another minute", async (t) => {
  const database = await openPostgresDouble(t);
  const clock = { at: 1_000_000 };
  await withServer(t, database, clock, async ({ received }) => {
    database.statements.reset();
    const [listener] = database.connections;

    await elapse(t, clock, database.statements, 30_000);
    await insertEvent(database.sqlite, clock);
    listener.emit("notification", { channel: "jskit_realtime_deliveries" });
    await database.statements.settled();
    assert.equal(received.length, 1);
    assert.equal(database.statements.reads(), 1);

    await elapse(t, clock, database.statements, 60_000);
    assert.equal(database.statements.reads(), 1, "nothing read after the woken read");
    assert.deepEqual(listener.sent, ["LISTEN jskit_realtime_deliveries", CHECK],
      "checked once, a minute after the notification rather than after the LISTEN");
  });
});

test("a check that fails ends the connection, listens on a new one, and reads once", async (t) => {
  const database = await openPostgresDouble(t, {
    answer: async (sql, connectionCount) => {
      if (sql === CHECK && connectionCount === 1) throw new Error("Connection terminated unexpectedly");
      return {};
    }
  });
  const clock = { at: 1_000_000 };
  await withServer(t, database, clock, async ({ received }) => {
    database.statements.reset();

    await elapse(t, clock, database.statements, 59_500);
    await insertEvent(database.sqlite, clock);
    await elapse(t, clock, database.statements, 1_000);

    const [failed, renewed] = database.connections;
    assert.equal(failed.released, true, "the failed connection goes back to the pool, ended");
    assert.deepEqual(renewed?.sent, ["LISTEN jskit_realtime_deliveries"]);
    assert.equal(database.statements.reads(), 1, "one read after listening again");
    assert.equal(received.length, 1, "what was published while it was not listening is delivered");
  });
});

test("a check that gets no answer in 10 seconds is treated as a failed one", async (t) => {
  const database = await openPostgresDouble(t, {
    answer: (sql, connectionCount) => (sql === CHECK && connectionCount === 1 ? new Promise(() => {}) : Promise.resolve({}))
  });
  const clock = { at: 1_000_000 };
  await withServer(t, database, clock, async () => {
    database.statements.reset();

    await elapse(t, clock, database.statements, 69_000);
    assert.equal(database.connections.length, 1, "still waiting for the answer");
    await elapse(t, clock, database.statements, 1_500);

    assert.equal(database.connections.length, 2, "it listens on a new connection");
    assert.equal(database.connections[0].released, true);
    assert.equal(database.statements.reads(), 1, "one read after listening again");
  });
});

test("an id a later one passed is read for 10 seconds, then the server reads nothing again", async (t) => {
  const database = await openPostgresDouble(t);
  const clock = { at: 1_000_000 };
  await withServer(t, database, clock, async () => {
    const [listener] = database.connections;
    await insertEvent(database.sqlite, clock);
    const [late] = await database.sqlite("realtime_deliveries").max({ id: "id" });
    await insertEvent(database.sqlite, clock);
    // The first id has not committed yet: as far as a reader can see, it is not there.
    await database.sqlite("realtime_deliveries").where("id", late.id).delete();
    listener.emit("notification", { channel: "jskit_realtime_deliveries" });
    await database.statements.settled();
    database.statements.reset();

    await elapse(t, clock, database.statements, 10_000);
    // Each 500 ms timer while the id is under 10 seconds outstanding reads it and the newer ids (19 timers, two reads
    // each); the 20th, at 10 seconds, gives it up and reads only the newer ids.
    assert.equal(database.statements.reads(), 19 * 2 + 1, "the outstanding id is read again on each 500 ms timer");
    database.statements.reset();
    await elapse(t, clock, database.statements, 50_000);
    assert.equal(database.statements.reads(), 0, "nothing read once the outstanding id is given up");
  });
});

// A publisher that stopped between its insert and its NOTIFY wakes nobody: the minute's check finds its event.
test("an event whose NOTIFY never came is read at the next check of the quiet connection", async (t) => {
  let database = null;
  database = await openPostgresDouble(t, {
    answer: async (sql) => (sql === CHECK ? { rows: await database.sqlite("realtime_deliveries").select("id").limit(1) } : {})
  });
  const clock = { at: 1_000_000 };
  await withServer(t, database, clock, async ({ received }) => {
    database.statements.reset();
    await insertEvent(database.sqlite, clock);
    await elapse(t, clock, database.statements, 30_000);
    assert.equal(received.length, 0, "no NOTIFY, so no read yet");
    await elapse(t, clock, database.statements, 30_000);
    assert.equal(received.length, 1, "the check found it and the server read it");
  });
});

// Each schema's table has its own channel, so servers in other schemas of the same database never wake this one.
test("a server listens and notifies on its schema's channel", async (t) => {
  // What a publish notifies, its own channel and the shared one, is asserted beside older servers below.
  const database = await openPostgresDouble(t);
  database.knex.raw = async (sql) => (/current_schema/u.test(sql) ? { rows: [{ schema: "tenant_a" }] } : {});
  const clock = { at: 1_000_000 };
  await withServer(t, database, clock, async () => {
    const [listener] = database.connections;
    const channel = listener.sent[0].replace(/^LISTEN /u, "");
    assert.match(channel, /^jskit_realtime_deliveries_[0-9a-f]{16}$/u, "the schema's own channel");
  });
  const other = await openPostgresDouble(t);
  other.knex.raw = async (sql) => (/current_schema/u.test(sql) ? { rows: [{ schema: "tenant_b" }] } : {});
  await withServer(t, other, { at: 1_000_000 }, async () => {
    assert.notEqual(other.connections[0].sent[0], database.connections[0].sent[0], "another schema listens elsewhere");
  });
});

// A rolling deploy runs servers before @jskit-ai/realtime 0.2.93 (WAKE_CHANNEL alone, no payload) beside newer ones.
test("beside older servers: their empty NOTIFY on the shared channel wakes a newer server, another schema's marked one does not, and a publish notifies both channels", async (t) => {
  const database = await openPostgresDouble(t);
  const notifies = [];
  database.knex.raw = async (sql, bindings) => {
    if (/current_schema/u.test(sql)) return { rows: [{ schema: "tenant_a" }] };
    notifies.push({ sql, bindings });
    return {};
  };
  const clock = { at: 1_000_000 };
  await withServer(t, database, clock, async ({ received }) => {
    const [listener] = database.connections;
    const own = listener.sent[0].replace(/^LISTEN /u, "");
    assert.deepEqual(listener.sent.slice(0, 2), [`LISTEN ${own}`, "LISTEN jskit_realtime_deliveries"], "both channels");
    const key = own.slice("jskit_realtime_deliveries_".length);
    database.statements.reset();

    await insertEvent(database.sqlite, clock);
    listener.emit("notification", { channel: "jskit_realtime_deliveries", payload: "0123456789abcdef" });
    listener.emit("notification", { channel: "jskit_realtime_deliveries", payload: key });
    await database.statements.settled();
    assert.equal(database.statements.reads(), 0,
      "a newer server's mark on the shared channel is ignored, another schema's or its own (which also notified its own channel)");

    listener.emit("notification", { channel: "jskit_realtime_deliveries", payload: "" });
    await database.statements.settled();
    assert.equal(received.length, 1, "an older server's NOTIFY wakes it");

    notifies.length = 0;
    const server = createDatabaseFanout({ database: { knex: database.knex }, logger, now: () => clock.at });
    await server.start(async () => {});
    await server.publish(ENVELOPE);
    await server.stop();
    const published = notifies.find(({ sql }) => /pg_notify/u.test(sql));
    assert.deepEqual(published.bindings, [own, "jskit_realtime_deliveries", key], "its own channel, and the shared one marked with its schema");
  });
});
