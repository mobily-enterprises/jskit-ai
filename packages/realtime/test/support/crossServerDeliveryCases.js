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
import { countStatements, elapse } from "./fanoutStatements.js";

// A test that hangs fails naming itself, well before the CI job's own 10-minute limit cuts the whole run off: about
// twice the longest measured time, as node:test takes a test's timeout only in its file. Under a full parallel run,
// copying a MySQL test database alone took about 23 s; on a test machine of 2 CPUs the slowest MariaDB case took
// 1.8 s (26 Dec 2026).
const TEST_TIMEOUT_MS = 50_000;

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
      return { authenticated: Boolean(id), actor: id ? { id, authIdentityId: `test:${id}` } : null };
    }
  };
  const runtime = createCapabilityRuntime({ providers: [EventProvider, RealtimeProvider, probe], inputs: {
    "runtime.config": {}, "runtime.env": { APP_ENV: "test" }, "runtime.fastify": { server: http }, "runtime.logger": logger,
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
    /** What an auth provider publishes once the logins of these provider identities ended and committed. */
    endLogins: (...authIdentityIds) => events.publish({ type: "auth.logins-ended", authIdentityIds }),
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

const ENVELOPE = Object.freeze({ eventName: "item.changed", payload: {}, targets: { broadcastAllClients: false, rooms: ["user:1"] } });

const countRows = async (knex) => Number((await knex("realtime_deliveries").count({ count: "*" }).first()).count);

/**
 * The cross-server delivery cases, on the database `openDatabase` gives: a Knex of the test's own, emptied after it.
 * @param {(context: import("node:test").TestContext) => Promise<import("knex").Knex>} openDatabase
 * @param {{ skip?: string | false, laterCommits?: boolean, notifies?: boolean }} [options] `laterCommits` where ids
 *   can commit out of order (MySQL, MariaDB and PostgreSQL, not SQLite's single writer); `notifies` where NOTIFY wakes
 *   the other servers at once (PostgreSQL), which read the table only when woken.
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

  test("an event published on one server reaches the entitled sockets of another sharing the database, once each", { skip, timeout: TEST_TIMEOUT_MS }, async (t) => {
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
      if (notifies) assert.ok(Date.now() - startedAt < 4_000, "NOTIFY woke the other server at once");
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

  // An account closed, or its sessions revoked, on one server: the auth provider announces it once committed, and its
  // sockets on every server end at once instead of at the next 30-second pass. The 30-second pass still catches a
  // login whose end nobody announced (authorization.test.js).
  test("a login that ends on one server ends its sockets on every server within a moment, and no other socket", { skip, timeout: TEST_TIMEOUT_MS }, async (t) => {
    const { sessions, servers: [first, second] } = await openServers(t, 2);
    sessions.set("carol", "3");
    try {
      const aliceOnSecond = await second.connect("alice");
      const aliceOnFirst = await first.connect("alice");
      const bobOnSecond = await second.connect("bob");
      const carolOnSecond = await second.connect("carol");
      // Alice's and Carol's sessions are revoked; only Alice's end is announced.
      sessions.delete("alice");
      sessions.delete("carol");
      const ended = [aliceOnSecond, aliceOnFirst].map(({ client }) =>
        once(client, "disconnect", { signal: AbortSignal.timeout(2_000) }));
      const startedAt = Date.now();
      await first.endLogins("test:1");
      const reasons = await Promise.all(ended);
      assert.ok(Date.now() - startedAt < 2_000, "Alice's sockets ended within two seconds, not at the 30-second pass");
      assert.deepEqual(reasons.map(([reason]) => reason), ["io server disconnect", "io server disconnect"],
        "the server that announced it and the other both disconnected Alice");
      // A marker to Bob alone, which checks no other socket: Carol's socket is checked again only by an event to her
      // or by the 30-second pass.
      const marker = arrival(bobOnSecond.client, "marker");
      await second.publish({ userId: 2 }, "marker");
      await marker;
      assert.equal(bobOnSecond.client.connected, true, "Bob, still signed in, stays connected");
      assert.equal(carolOnSecond.client.connected, true, "a revocation nobody announced waits for the next check of Carol");
    } finally {
      await Promise.all([first.stop(), second.stop()]);
    }
  });

  test("a server that starts later delivers only the events published after it started", { skip, timeout: TEST_TIMEOUT_MS }, async (t) => {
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
    { skip: skip || (!laterCommits && "SQLite has one writer, so its ids commit in order"), timeout: TEST_TIMEOUT_MS }, async (t) => {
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

  test("a publish deletes the events older than two minutes, at most once every 30 seconds", { skip, timeout: TEST_TIMEOUT_MS }, async (t) => {
    const knex = await openDatabase(t);
    await realtimeDeliveries.up(knex);
    const clock = { at: 1_000_000 };
    const statements = countStatements(knex);
    const publisher = createDatabaseFanout({ database: { knex }, logger, now: () => clock.at });
    // Each publish's delete, which runs beside it, has ended before the next publish.
    const publish = async () => {
      await publisher.publish(ENVELOPE);
      await statements.settled();
    };
    await publish();
    await publish();
    clock.at += 60_000;
    await publish();
    clock.at += 61_000;
    const received = [];
    const reader = createDatabaseFanout({ database: { knex }, logger, now: () => clock.at });
    await reader.start(async (value) => { received.push(value); });
    try {
      await statements.settled();
      assert.deepEqual(received, [], "a server that starts reads none of the events stored before it");
      await publish();
      assert.equal(await countRows(knex), 2, "the two events published more than two minutes ago are deleted, the later ones kept");
      clock.at += 10_000;
      await publish();
      assert.equal(statements.deletes(), 3,
        "the first publish, the one 60 s later and the one 61 s after that delete; the one 10 s after the last does not");
    } finally {
      await reader.stop();
    }
  });

  // A NOTIFY channel is the whole database's: the servers of another application, or another test file, in another
  // schema of the same database publish without waking this one.
  test("a server is woken only by its own schema's events, never by another schema's in the same database", { skip: skip || (notifies ? false : "NOTIFY is PostgreSQL's"), timeout: TEST_TIMEOUT_MS }, async (t) => {
    const [ours, theirs] = [await openDatabase(t), await openDatabase(t)];
    await realtimeDeliveries.up(ours);
    await realtimeDeliveries.up(theirs);
    const statements = countStatements(ours);
    const received = [];
    const server = createDatabaseFanout({ database: { knex: ours }, logger });
    const neighbour = createDatabaseFanout({ database: { knex: ours }, logger });
    const other = createDatabaseFanout({ database: { knex: theirs }, logger });
    await server.start(async (value) => { received.push(value); });
    await neighbour.start(async () => {});
    await other.start(async () => {});
    const event = (eventName) => ({ eventName, payload: {}, targets: { broadcastAllClients: true, rooms: [] } });
    try {
      await statements.settled();
      statements.reset();
      // A listener gets notifications in commit order: once the neighbour's later event has arrived, the other
      // schema's earlier NOTIFY would have woken the server already.
      await other.publish(event("theirs.changed"));
      await neighbour.publish(event("ours.changed"));
      for (const started = Date.now(); received.length === 0;) {
        assert.ok(Date.now() - started < 4_000, "the server's own schema's NOTIFY woke it");
        await new Promise((resolve) => setImmediate(resolve));
      }
      // The neighbour hears its own NOTIFY on its own connection, which may come a moment after this server's read.
      for (const started = Date.now(); statements.reads() < 2;) {
        assert.ok(Date.now() - started < 4_000, "the neighbour read once for its own schema's event");
        await new Promise((resolve) => setImmediate(resolve));
      }
      await statements.settled();
      assert.deepEqual(received.map((envelope) => envelope.eventName), ["ours.changed"]);
      // Both servers on this schema read once, for its own event; the other schema's woke neither.
      assert.equal(statements.reads(), 2, "one read each, for their own schema's event");
    } finally {
      await other.stop();
      await neighbour.stop();
      await server.stop();
    }
  });

  // During a rolling deploy, servers before @jskit-ai/realtime 0.2.93 notify and listen on jskit_realtime_deliveries
  // alone, with no payload.
  test("an older server's NOTIFY wakes a newer one, and a newer one's publish wakes an older one", { skip: skip || (notifies ? false : "NOTIFY is PostgreSQL's"), timeout: TEST_TIMEOUT_MS }, async (t) => {
    const knex = await openDatabase(t);
    await realtimeDeliveries.up(knex);
    const received = [];
    const server = createDatabaseFanout({ database: { knex }, logger });
    await server.start(async (value) => { received.push(value); });
    const older = await knex.client.acquireConnection();
    const heard = [];
    older.on("notification", (message) => heard.push(message));
    await older.query("LISTEN jskit_realtime_deliveries");
    try {
      // An older server's publish: its row, then a NOTIFY on the shared channel with no payload.
      await knex("realtime_deliveries").insert({ origin: "older-server", envelope: JSON.stringify({ eventName: "older.changed", payload: {}, targets: { broadcastAllClients: true, rooms: [] } }), created_at: Date.now() });
      await knex.raw("select pg_notify('jskit_realtime_deliveries', '')");
      for (const started = Date.now(); received.length === 0;) {
        assert.ok(Date.now() - started < 4_000, "the older server's NOTIFY woke the newer one");
        await new Promise((resolve) => setImmediate(resolve));
      }
      heard.length = 0;
      await server.publish({ eventName: "newer.changed", payload: {}, targets: { broadcastAllClients: true, rooms: [] } });
      for (const started = Date.now(); heard.length === 0;) {
        assert.ok(Date.now() - started < 4_000, "the newer server's publish notified the shared channel an older server listens on");
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.match(heard[0].payload, /^[0-9a-f]{16}$/u, "marked with its schema");
    } finally {
      await older.query("UNLISTEN *");
      await knex.client.releaseConnection(older);
      await server.stop();
    }
  });

  test("an idle server deletes nothing over a minute, and reads the table only where nothing wakes it", { skip, timeout: TEST_TIMEOUT_MS }, async (t) => {
    const knex = await openDatabase(t);
    await realtimeDeliveries.up(knex);
    const clock = { at: 1_000_000 };
    const statements = countStatements(knex);
    t.mock.timers.enable({ apis: ["setInterval"] });
    const server = createDatabaseFanout({ database: { knex }, logger, now: () => clock.at });
    await server.start(async () => {});
    try {
      await statements.settled();
      statements.reset();
      await elapse(t, clock, statements, 60_000);
      assert.equal(statements.deletes(), 0, "nothing is deleted while nothing is published");
      // On PostgreSQL the table's channel is its schema's, so other files' servers in their own schemas never wake it.
      assert.equal(statements.reads(), notifies ? 0 : 120, notifies ? "an idle server woken by NOTIFY reads nothing" : "the server reads every 500 ms");
    } finally {
      await server.stop();
      // Before the after hooks, so the pool's own interval is cleared for real when the database closes.
      t.mock.timers.reset();
    }
  });
}

export { crossServerDeliveryCases };
