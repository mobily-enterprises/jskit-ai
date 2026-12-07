import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { io as connect } from "socket.io-client";
import { createCapabilityRuntime, defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { EventProvider } from "@jskit-ai/kernel/server/runtime";
import { RealtimeProvider } from "../../src/server/RealtimeProvider.js";
import { createDatabaseFanout } from "../../src/server/realtimeFanout.js";
import realtimeDeliveries from "../../migrations/realtime_deliveries.cjs";

// Two servers of one application, each its own runtime and HTTP server, sharing one database and no Redis, as several
// copies behind a router without sticky routing run. A browser's socket reaches one of them only.

const logger = Object.freeze({ debug() {}, info() {}, warn() {}, error() {} });

// A wait that fails instead of hanging when the event never comes.
const arrival = (emitter, name) => once(emitter, name, { signal: AbortSignal.timeout(10_000) });

/**
 * One server: a realtime runtime on its own HTTP server, over the shared database. Sessions name their actors, and
 * the auth service refuses `secret.changed` to actor 2, so a socket in the event's rooms is still checked on the
 * server it is connected to.
 * @param {import("knex").Knex} knex
 * @param {Map<string, string>} sessions
 */
async function startServer(knex, sessions) {
  const http = createServer();
  let events;
  let realtime;
  const probe = defineProvider({
    id: "test.cross-server.probe",
    requires: { eventsCapability: "runtime.events", realtimeCapability: "runtime.realtime" },
    setup({ eventsCapability, realtimeCapability }) {
      events = eventsCapability;
      realtime = realtimeCapability;
      return {};
    }
  });
  const authService = {
    realtime: {
      requireAuthentication: true,
      authorizeEvent: ({ actor, event }) => !(event.name === "secret.changed" && actor.id === "2")
    },
    async authenticateRequest(request) {
      const id = sessions.get(request.cookies.session);
      return { authenticated: Boolean(id), actor: id ? { id } : null };
    }
  };
  const runtime = createCapabilityRuntime({ providers: [EventProvider, RealtimeProvider, probe], inputs: {
    "runtime.config": {}, "runtime.env": {}, "runtime.fastify": { server: http }, "runtime.logger": logger,
    "auth.service": authService, "runtime.database": { knex }
  } });
  await runtime.start();
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const url = `http://127.0.0.1:${http.address().port}`;
  const clients = [];
  return {
    realtime,
    publish: (audience, name) => events.publish({ type: "entity.changed", realtime: { audience, event: name, payload: { name } } }),
    /** A signed-in browser's socket on this server, and every event it receives, by name, in order. */
    async connect(session) {
      const client = connect(url, { transports: ["websocket"], extraHeaders: { Cookie: `session=${session}` }, reconnection: false });
      clients.push(client);
      const received = [];
      client.onAny((name) => received.push(name));
      await arrival(client, "connect");
      return { client, received };
    },
    async stop() {
      for (const client of clients) client.disconnect();
      await runtime.shutdown();
      http.closeAllConnections();
      await new Promise((resolve) => http.close(resolve));
    }
  };
}

/**
 * Publishes a marker to every socket and waits until each has it: events on one connection arrive in order, so an
 * earlier event a socket has not received by then was never sent to it.
 * @param {Awaited<ReturnType<typeof startServer>>} server
 * @param {Array<{ client: import("socket.io-client").Socket }>} sockets
 */
async function afterMarker(server, ...sockets) {
  const markers = sockets.map(({ client }) => arrival(client, "marker"));
  await server.publish("all_clients", "marker");
  await Promise.all(markers);
}

const named = (received, name) => received.filter((value) => value === name).length;

/**
 * The cross-server delivery cases, on the database `openDatabase` gives: a Knex of the test's own, emptied after it.
 * @param {(context: import("node:test").TestContext) => Promise<import("knex").Knex>} openDatabase
 * @param {{ skip?: string | false, laterCommits?: boolean, notifies?: boolean }} [options] `laterCommits` where ids
 *   can commit out of order (MySQL, MariaDB and PostgreSQL, not SQLite's single writer); `notifies` where NOTIFY wakes
 *   the other servers at once (PostgreSQL), long before their five-second timer would read.
 */
function crossServerDeliveryCases(openDatabase, { skip = false, laterCommits = true, notifies = false } = {}) {
  async function openServers(t, count) {
    const knex = await openDatabase(t);
    await realtimeDeliveries.up(knex);
    const sessions = new Map([["alice", "1"], ["bob", "2"]]);
    const servers = [];
    for (let index = 0; index < count; index += 1) servers.push(await startServer(knex, sessions));
    return { knex, sessions, servers };
  }

  test("an event published on one server reaches the entitled sockets of another sharing the database, once each", { skip }, async (t) => {
    const { servers: [first, second] } = await openServers(t, 2);
    const startedAt = Date.now();
    try {
      const aliceOnSecond = await second.connect("alice");
      const bobOnSecond = await second.connect("bob");
      const aliceOnFirst = await first.connect("alice");
      const sockets = [aliceOnSecond, bobOnSecond, aliceOnFirst];

      await first.publish({ userId: 1 }, "item.changed");
      await first.publish("all_clients", "secret.changed");
      await afterMarker(first, ...sockets);
      if (notifies) assert.ok(Date.now() - startedAt < 4_000, "NOTIFY woke the other server before its timer read");
      assert.equal(named(aliceOnSecond.received, "item.changed"), 1, "Alice's socket on the other server gets it once");
      assert.equal(named(aliceOnFirst.received, "item.changed"), 1, "Alice's socket on the publishing server gets it once");
      assert.equal(named(bobOnSecond.received, "item.changed"), 0, "Bob is outside Alice's room on the other server");
      assert.equal(named(aliceOnSecond.received, "secret.changed"), 1);
      assert.equal(named(bobOnSecond.received, "secret.changed"), 0,
        "the receiving server's own authorization still refuses Bob the event");

      await second.publish({ userId: 1 }, "item.changed");
      await afterMarker(second, ...sockets);
      assert.deepEqual(sockets.map(({ received }) => named(received, "item.changed")), [2, 0, 2],
        "an event published on the second server reaches the first server's sockets too");
      assert.equal(second.realtime.diagnostics().databaseFanout, true);
    } finally {
      await Promise.all([first.stop(), second.stop()]);
    }
  });

  test("a server that starts later delivers only the events published after it started", { skip }, async (t) => {
    const knex = await openDatabase(t);
    await realtimeDeliveries.up(knex);
    const sessions = new Map([["alice", "1"]]);
    const first = await startServer(knex, sessions);
    let second = null;
    try {
      for (let index = 0; index < 3; index += 1) await first.publish({ userId: 1 }, "item.changed");
      second = await startServer(knex, sessions);
      const alice = await second.connect("alice");
      await first.publish({ userId: 1 }, "item.changed");
      await afterMarker(first, alice);
      assert.equal(named(alice.received, "item.changed"), 1, "the events stored before it started are not replayed");
    } finally {
      await Promise.all([first.stop(), second?.stop()]);
    }
  });

  test("an event whose id commits after a later event's still reaches the other server, once",
    { skip: skip || (!laterCommits && "SQLite has one writer, so its ids commit in order") }, async (t) => {
      const { knex, servers: [first, second] } = await openServers(t, 2);
      const transaction = await knex.transaction();
      try {
        const alice = await second.connect("alice");
        // A publish whose insert took its id and has not committed yet, as one on a third server at the same moment.
        await transaction("realtime_deliveries").insert({
          origin: "a-third-server",
          envelope: JSON.stringify({ eventName: "late.changed", payload: {}, targets: { broadcastAllClients: false, rooms: ["user:1"] } }),
          created_at: Date.now()
        });
        await first.publish({ userId: 1 }, "item.changed");
        await afterMarker(first, alice);
        assert.equal(named(alice.received, "late.changed"), 0);
        await transaction.commit();
        if (named(alice.received, "late.changed") === 0) await arrival(alice.client, "late.changed");
        await afterMarker(first, alice);
        assert.equal(named(alice.received, "late.changed"), 1);
        assert.equal(named(alice.received, "item.changed"), 1);
      } finally {
        if (!transaction.isCompleted()) await transaction.rollback();
        await Promise.all([first.stop(), second.stop()]);
      }
    });

  test("events older than two minutes are deleted, so the table holds only recent ones", { skip }, async (t) => {
    const knex = await openDatabase(t);
    await realtimeDeliveries.up(knex);
    let clock = 1_000_000;
    const now = () => clock;
    const envelope = { eventName: "item.changed", payload: {}, targets: { broadcastAllClients: false, rooms: ["user:1"] } };
    const publisher = createDatabaseFanout({ database: { knex }, logger, now });
    await publisher.publish(envelope);
    await publisher.publish(envelope);
    clock += 60_000;
    await publisher.publish(envelope);
    clock += 61_000;
    const received = [];
    const reader = createDatabaseFanout({ database: { knex }, logger, now });
    await reader.start(async (value) => { received.push(value); });
    try {
      const deadline = Date.now() + 10_000;
      while ((await knex("realtime_deliveries").count({ count: "*" }).first()).count > 1 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.equal(Number((await knex("realtime_deliveries").count({ count: "*" }).first()).count), 1,
        "the two events published more than two minutes ago are deleted, the later one kept");
      assert.deepEqual(received, [], "a server that starts reads none of the events stored before it");
    } finally {
      await reader.stop();
    }
  });
}

export { crossServerDeliveryCases };
