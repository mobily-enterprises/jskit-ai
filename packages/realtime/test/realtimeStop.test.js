import assert from "node:assert/strict";
import test from "node:test";
import { createPackageTestKnex } from "@jskit-ai/database-runtime/server/testDatabases";
import { createAudienceContributors } from "../src/server/realtimeAudience.js";
import { createRealtimeDelivery } from "../src/server/realtimeDelivery.js";
import { createDatabaseFanout } from "../src/server/realtimeFanout.js";
import realtimeDeliveries from "../migrations/realtime_deliveries.cjs";
import { countStatements } from "./support/fanoutStatements.js";

// A stopping server closes its database after realtime stops: realtime must leave nothing asking it for a connection,
// or the pool's wait for one keeps the process alive after the close.

const logger = Object.freeze({ debug() {}, info() {}, warn() {}, error() {} });

const ENVELOPE = Object.freeze({ eventName: "item.changed", payload: {}, targets: { broadcastAllClients: false, rooms: ["user:1"] } });

// A promise the test settles itself.
function gate() {
  let open = null;
  const opened = new Promise((resolve) => { open = resolve; });
  return { opened, open };
}

// Whether `promise` has settled after the work waiting on it has run.
async function isSettled(promise) {
  let done = false;
  promise.then(() => { done = true; }, () => { done = true; });
  for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  return done;
}

async function openDatabase(t) {
  const knex = await createPackageTestKnex(t, { environment: { ...process.env, DB_CLIENT: "" } });
  await realtimeDeliveries.up(knex);
  return knex;
}

test("a stopped fan-out publishes nothing: no statement reaches the database", async (t) => {
  const knex = await openDatabase(t);
  const server = createDatabaseFanout({ database: { knex }, logger });
  await server.start(async () => {});
  await server.stop();
  const statements = countStatements(knex);

  await server.publish(ENVELOPE);
  await statements.settled();
  assert.equal(statements.reads() + statements.deletes(), 0);
  assert.equal(Number((await knex("realtime_deliveries").count({ count: "*" }).first()).count), 0, "nothing was inserted");
});

test("a fan-out's stop waits for the publishes in flight", async (t) => {
  const sqlite = await openDatabase(t);
  const slow = gate();
  // The application's database, whose insert into realtime_deliveries waits until the test lets it through.
  const knex = Object.assign((table) => {
    const query = sqlite(table);
    const insert = query.insert.bind(query);
    query.insert = (row) => slow.opened.then(() => insert(row));
    return query;
  }, { client: sqlite.client, raw: sqlite.raw.bind(sqlite) });
  const server = createDatabaseFanout({ database: { knex }, logger });
  await server.start(async () => {});

  const publishing = server.publish(ENVELOPE);
  const stopping = server.stop();
  assert.equal(await isSettled(stopping), false, "the publish is still waiting for its insert");
  slow.open();
  await publishing;
  await stopping;
  assert.equal(Number((await sqlite("realtime_deliveries").count({ count: "*" }).first()).count), 1);
});

test("a stopped delivery hands no event or ended login to the other servers, and checks no socket", async () => {
  const published = [];
  let checks = 0;
  const socket = {
    connected: true, data: { actorId: "1" }, rooms: new Set(["user:1"]),
    handshake: { headers: {} }, request: { headers: {}, socket: {} }, conn: {},
    disconnect() { this.connected = false; }, emit() {}
  };
  const delivery = createRealtimeDelivery({
    logger,
    audiences: createAudienceContributors(),
    authService: {
      realtime: { requireAuthentication: true },
      async authenticateRequest() {
        checks += 1;
        return { authenticated: false };
      }
    },
    io: { emit() {}, to() {}, on() {}, off() {}, sockets: { sockets: new Map([["s1", socket]]) } }
  });
  delivery.start({ databaseFanout: { async publish(envelope) { published.push(envelope); } } });
  delivery.stop();

  await delivery.endLogins({ authIdentityIds: ["local:usr_ada"] });
  await delivery.handle({ type: "item.changed", realtime: { event: "item.changed", audience: "all_clients" } });
  assert.deepEqual(published, []);
  assert.equal(checks, 0);
  assert.equal(socket.connected, true);
});
