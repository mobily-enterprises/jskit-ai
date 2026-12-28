import assert from "node:assert/strict";
import test from "node:test";
import { createPackageTestKnex } from "@jskit-ai/database-runtime/server/testDatabases";
import { createDatabaseFanout } from "../src/server/realtimeFanout.js";
import realtimeDeliveries from "../migrations/realtime_deliveries.cjs";
import { countStatements, elapse } from "./support/fanoutStatements.js";

// 11 Dec 2026, the owner: a JSKIT app on a database starts while its database is down and reports itself unhealthy
// (its health check), with a message that says so; realtime refused to start then, saying to run the migrations. Only a
// database that answers without the realtime_deliveries table is refused, as the migrations are what it lacks.

const ENVELOPE = Object.freeze({ eventName: "item.changed", payload: {}, targets: { broadcastAllClients: false, rooms: ["user:1"] } });

function recordingLogger() {
  const lines = { info: [], warn: [], error: [] };
  return { lines, logger: { debug() {}, info: (...args) => lines.info.push(args.at(-1)), warn: (...args) => lines.warn.push(args.at(-1)),
    error: (...args) => lines.error.push(args.at(-1)) } };
}

/** A knex that throws as a database that refuses connections does, until `answer()`; `refusals()` counts its refusals. */
function unansweredDatabase(knex) {
  let answering = false;
  let refusals = 0;
  const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9"), { code: "ECONNREFUSED" });
  const proxy = Object.assign((...args) => {
    if (!answering) {
      refusals += 1;
      throw refused;
    }
    return knex(...args);
  }, { client: knex.client, raw: (...args) => knex.raw(...args) });
  return { database: { knex: proxy }, answer: () => { answering = true; }, refusals: () => refusals };
}

test("a database without the realtime_deliveries table refuses the start, naming the migrations", async (t) => {
  const knex = await createPackageTestKnex(t, { environment: { ...process.env, DB_CLIENT: "" } });
  const { logger } = recordingLogger();
  const server = createDatabaseFanout({ database: { knex }, logger });
  await assert.rejects(server.start(async () => {}),
    /realtime_deliveries table, which this database does not have: run the application's migrations \(npm run db:migrate\)\./u);
  await server.stop();
});

test("a database that does not answer starts the server with one clear warning, and its events arrive once it answers", async (t) => {
  const knex = await createPackageTestKnex(t, { environment: { ...process.env, DB_CLIENT: "" } });
  await realtimeDeliveries.up(knex);
  const statements = countStatements(knex);
  const clock = { at: 1_000_000 };
  const { lines, logger } = recordingLogger();
  const { database, answer } = unansweredDatabase(knex);
  const received = [];
  // The retry timers run on the mocked clock; the real ones are back before the after hooks close the database.
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const server = createDatabaseFanout({ database, logger, now: () => clock.at });
  const peer = createDatabaseFanout({ database: { knex }, logger: recordingLogger().logger, now: () => clock.at });
  try {
    await server.start(async (envelope) => { received.push(envelope); });
    assert.equal(lines.warn.length, 1);
    assert.match(lines.warn[0], /^Realtime could not read its realtime_deliveries table because the database did not answer \(connect ECONNREFUSED 127\.0\.0\.1:9\)\. The server starts anyway, without the other servers' realtime events, and tries again every 5 seconds until the database answers\.$/u);
    assert.deepEqual(lines.error, [], "a database that does not answer is no missing migration");

    answer();
    await elapse(t, clock, statements, 4_500);
    assert.deepEqual(lines.info, [], "the first read is tried again 5 seconds after it failed, not before");
    await elapse(t, clock, statements, 500);
    assert.deepEqual(lines.info, ["Realtime reaches the database: it delivers the other servers' events again."]);

    await peer.start(async () => {});
    await peer.publish(ENVELOPE);
    await elapse(t, clock, statements, 500);
    assert.deepEqual(received, [ENVELOPE], "the other server's event arrives once the database answers");
    assert.equal(lines.warn.length, 1, "one warning for the outage");
  } finally {
    await peer.stop();
    await server.stop();
    t.mock.timers.reset();
  }
});

test("a server stopped while its database never answered stops at once", async (t) => {
  const knex = await createPackageTestKnex(t, { environment: { ...process.env, DB_CLIENT: "" } });
  const statements = countStatements(knex);
  const clock = { at: 1_000_000 };
  const { database, refusals } = unansweredDatabase(knex);
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const server = createDatabaseFanout({ database, logger: recordingLogger().logger, now: () => clock.at });
  try {
    await server.start(async () => {});
    await elapse(t, clock, statements, 5_000);
    assert.equal(refusals(), 2, "the first read was tried again, once, and the database refused it too");
  } finally {
    await server.stop();
    t.mock.timers.reset();
  }
});
