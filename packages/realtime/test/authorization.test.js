import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { io as connect } from "socket.io-client";
import { createSocketIoServer, closeSocketIoServer } from "../src/server/runtime.js";
import { createRealtimeDelivery } from "../src/server/realtimeDelivery.js";
import { createAudienceContributors, registerSocketAudienceBootstrap } from "../src/server/realtimeAudience.js";

const logger = { debug() {}, warn() {} };

// A wait that fails instead of hanging when the event never comes.
const arrival = (emitter, name) => once(emitter, name, { signal: AbortSignal.timeout(5_000) });

// A bulk contributor's answer: each asked actor's scopes.
const scopesByActor = (actorIds, scopesOf) => new Map(actorIds.map((actorId) => [actorId, scopesOf(actorId)]));

// Real sockets whose session cookies name their actors. `checks` lists each
// authentication's session cookie, so a test sees which sockets were checked,
// `profileSyncs` those that asked the provider to sync the profile, and
// `sessionRefreshes` those that let it refresh the session. Sessions in
// `expired` answer that they need a refresh.
async function signedInSockets(t, { audiences = createAudienceContributors(), requireAuthentication = true, realtime = {}, logger: serverLogger = logger } = {}) {
  const httpServer = createServer();
  const io = createSocketIoServer({ httpServer });
  const sessions = new Map();
  const expired = new Set();
  const checks = [];
  const profileSyncs = [];
  const sessionRefreshes = [];
  const authService = {
    realtime: { requireAuthentication, ...realtime },
    async authenticateRequest(request, { syncProfile = true, refreshSession = true } = {}) {
      checks.push(request.cookies.session);
      if (syncProfile) profileSyncs.push(request.cookies.session);
      if (refreshSession) sessionRefreshes.push(request.cookies.session);
      if (expired.has(request.cookies.session)) return { authenticated: false, refreshRequired: true };
      const id = sessions.get(request.cookies.session);
      return { authenticated: Boolean(id), actor: id ? { id } : null };
    }
  };
  registerSocketAudienceBootstrap({ io, authService, logger: serverLogger, audiences });
  const delivery = createRealtimeDelivery({ io, authService, logger: serverLogger, audiences });
  delivery.start();
  t.after(async () => {
    delivery.stop();
    await closeSocketIoServer(io);
    httpServer.closeAllConnections();
    await new Promise((resolve) => httpServer.close(resolve));
  });
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const url = `http://127.0.0.1:${httpServer.address().port}`;
  return {
    checks,
    expired,
    profileSyncs,
    sessionRefreshes,
    sessions,
    io,
    url,
    publish: (audience, name = "item.changed") => delivery.handle({
      type: "entity.changed", realtime: { audience, event: name, payload: { name } }
    }),
    async connect(session) {
      const client = connect(url, { transports: ["websocket"], extraHeaders: { Cookie: `session=${session}` }, reconnection: false });
      t.after(() => client.disconnect());
      const received = [];
      client.on("item.changed", (payload) => received.push(payload));
      await arrival(client, "connect");
      return { client, received };
    }
  };
}

// Events on one connection arrive in order, so once a later marker arrives an
// earlier event that was not received was never sent.
async function afterMarker(f, userId, ...clients) {
  const markers = clients.map((client) => arrival(client, "marker"));
  await f.publish({ userId }, "marker");
  await Promise.all(markers);
}

const event = {
  type: "entity.changed", entity: "session", entityId: "s1",
  meta: { secret: "server-only" },
  realtime: {
    audience: ["all_clients", { userId: 1 }], event: "conversation.changed",
    payload: { projectSlug: "private", conversationLogPatch: { text: "private answer" } }
  }
};

test("invalid authorization configuration fails closed at startup", () => {
  const io = { emit() {}, to() {} };
  const audiences = createAudienceContributors();
  assert.throws(() => createRealtimeDelivery({ io, logger, audiences, authService: {
    authenticateRequest() {}, realtime: { authorizeEvent: true }
  } }), /authorizeEvent must be a function/u);
  assert.throws(() => registerSocketAudienceBootstrap({ io: { use() {}, on() {} }, logger, audiences, authService: {
    authenticateRequest() {}, realtime: { holdSocket: true }
  } }), /holdSocket must be a function/u);
});

test("real sockets authorize each conversation delivery and disconnect a revoked session", async (t) => {
  const httpServer = createServer();
  const io = createSocketIoServer({ httpServer });
  const users = new Map([["allowed", { id: "1" }], ["denied", { id: "2" }]]);
  let permitted = "1";
  const authService = {
    realtime: {
      requireAuthentication: true,
      authorizeEvent: ({ actor }) => actor.id === permitted
    },
    async authenticateRequest(request) {
      const actor = users.get(request.cookies.session);
      return { authenticated: Boolean(actor), actor };
    }
  };
  const audiences = createAudienceContributors();
  registerSocketAudienceBootstrap({ io, authService, logger, audiences });
  const delivery = createRealtimeDelivery({ io, authService, logger, audiences });
  delivery.start();
  t.after(async () => {
    delivery.stop();
    await closeSocketIoServer(io);
    httpServer.closeAllConnections();
    await new Promise((resolve) => httpServer.close(resolve));
  });
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const url = `http://127.0.0.1:${httpServer.address().port}`;
  const received = { allowed: [], denied: [] };
  const clients = {};
  for (const session of ["allowed", "denied"]) {
    const socket = connect(url, { transports: ["websocket"], extraHeaders: { Cookie: `session=${session}` }, reconnection: false });
    clients[session] = socket;
    t.after(() => socket.disconnect());
    socket.on("conversation.changed", (payload) => received[session].push(payload));
    await once(socket, "connect");
  }
  const answer = once(clients.allowed, "conversation.changed");
  await delivery.handle(event);
  await answer;
  assert.equal(received.allowed.length, 1);
  assert.equal(received.allowed[0].conversationLogPatch.text, "private answer");
  assert.equal(Object.hasOwn(received.allowed[0], "meta"), false);
  assert.equal(received.denied.length, 0);
  permitted = "2";
  const nextAnswer = once(clients.denied, "conversation.changed");
  await delivery.handle(event);
  await nextAnswer;
  assert.equal(received.allowed.length, 1);
  users.delete("denied");
  const disconnected = once(clients.denied, "disconnect");
  await delivery.handle(event);
  await disconnected;
  assert.equal(received.denied.length, 1);
});

test("guarded delivery checks only the sockets that can receive an event, once per login", async (t) => {
  const f = await signedInSockets(t);
  f.sessions.set("alice", "1").set("bob", "2").set("carol", "3");
  const [aliceTab, aliceOtherTab] = [await f.connect("alice"), await f.connect("alice")];
  await f.connect("bob");
  await f.connect("carol");

  f.checks.length = 0;
  const reached = [arrival(aliceTab.client, "item.changed"), arrival(aliceOtherTab.client, "item.changed")];
  await f.publish({ userId: 1 });
  await Promise.all(reached);
  assert.deepEqual(f.checks, ["alice"], "Only Alice's tabs can receive, and they share one login check");

  f.checks.length = 0;
  await f.publish("all_clients");
  assert.deepEqual(f.checks.sort(), ["alice", "bob", "carol"], "A broadcast checks each login once");

  // The shared check still stops a revoked login on the very next publish.
  await afterMarker(f, 1, aliceTab.client, aliceOtherTab.client);
  f.sessions.delete("alice");
  const received = aliceTab.received.length + aliceOtherTab.received.length;
  const disconnected = [arrival(aliceTab.client, "disconnect"), arrival(aliceOtherTab.client, "disconnect")];
  await f.publish({ userId: 1 });
  await Promise.all(disconnected);
  assert.equal(aliceTab.received.length + aliceOtherTab.received.length, received);
});

test("a socket its auth service holds until its login ends is authenticated at its handshake, not once per publish", async (t) => {
  // The service's holds: each login's close callbacks, as a session store holding connections keeps them.
  const holds = new Map();
  const authorized = [];
  const f = await signedInSockets(t, { realtime: {
    holdSocket(request, close) {
      const session = request.cookies.session;
      holds.set(session, [...(holds.get(session) || []), close]);
      return () => holds.set(session, (holds.get(session) || []).filter((held) => held !== close));
    },
    authorizeEvent({ actor }) {
      authorized.push(actor.id);
      return true;
    }
  } });
  f.sessions.set("alice", "1").set("bob", "2");
  const [aliceTab, aliceOtherTab] = [await f.connect("alice"), await f.connect("alice")];
  const bob = await f.connect("bob");

  async function checksFor(publishes) {
    f.checks.length = 0;
    authorized.length = 0;
    for (let index = 0; index < publishes; index += 1) await f.publish({ userId: 1 });
    await afterMarker(f, 1, aliceTab.client, aliceOtherTab.client);
    return { checks: f.checks.length, authorized: authorized.length };
  }
  const one = await checksFor(1);
  const many = await checksFor(20);
  assert.equal(many.checks, one.checks, `20 publishes authenticated ${many.checks} times, 1 publish ${one.checks}`);
  assert.equal(one.checks, 0);
  assert.equal(many.authorized, 2 * 21, "Each delivery is still authorized, with the held actor");
  assert.equal(aliceTab.received.length, 21);
  assert.equal(holds.get("alice").length, 2);

  // The login ending closes its sockets at once, with no publish, and leaves other logins connected.
  const disconnected = [arrival(aliceTab.client, "disconnect"), arrival(aliceOtherTab.client, "disconnect")];
  for (const close of holds.get("alice")) close();
  await Promise.all(disconnected);
  assert.deepEqual(holds.get("alice"), [], "A disconnected socket releases its hold");
  await afterMarker(f, 2, bob.client);
  assert.equal(bob.client.connected, true);
});

test("a socket its auth service cannot hold is disconnected, with a warning naming why", async (t) => {
  const warnings = [];
  const f = await signedInSockets(t, {
    logger: { ...logger, warn: (details, message) => warnings.push({ details, message }) },
    realtime: {
      holdSocket(request) {
        if (request.cookies.session === "bob") throw new Error("session store unavailable");
        // Alice's hold answers no release function.
      }
    }
  });
  f.sessions.set("alice", "1").set("bob", "2");
  for (const session of ["alice", "bob"]) {
    const client = connect(f.url, { transports: ["websocket"], extraHeaders: { Cookie: `session=${session}` }, reconnection: false });
    t.after(() => client.disconnect());
    // Both listeners before the handshake: the server disconnects the socket as it connects.
    const connected = arrival(client, "connect");
    const disconnected = arrival(client, "disconnect");
    await connected;
    assert.equal((await disconnected)[0], "io server disconnect", session);
  }
  assert.deepEqual(warnings, [
    { details: { error: "Realtime holdSocket must return a release function." }, message: "Realtime socket hold failed." },
    { details: { error: "session store unavailable" }, message: "Realtime socket hold failed." }
  ]);
});

test("membership changes and revoked logins take effect on the very next publish", async (t) => {
  const memberships = new Map([["1", [7]], ["2", []]]);
  const audiences = createAudienceContributors();
  audiences.register({
    id: "test.memberships",
    resolveActorsScopes: (actorIds) => scopesByActor(
      actorIds,
      (actorId) => (memberships.get(actorId) || []).map((id) => ({ kind: "workspace", id }))
    )
  });
  const f = await signedInSockets(t, { audiences });
  f.sessions.set("alice", "1").set("bob", "2");
  const alice = await f.connect("alice");
  const bob = await f.connect("bob");

  await f.publish({ workspaceId: 7 });
  await afterMarker(f, 1, alice.client);
  await afterMarker(f, 2, bob.client);
  assert.equal(alice.received.length, 1);
  assert.equal(bob.received.length, 0);

  // Granted: Bob was outside the room, and still receives the next publish.
  memberships.set("2", [7]);
  const granted = arrival(bob.client, "item.changed");
  await f.publish({ workspaceId: 7 });
  await granted;

  // Removed: Alice was inside the room, and does not receive the next publish.
  await afterMarker(f, 1, alice.client);
  const aliceReceived = alice.received.length;
  memberships.set("1", []);
  await f.publish({ workspaceId: 7 });
  await afterMarker(f, 1, alice.client);
  assert.equal(alice.received.length, aliceReceived);

  // A room no contributor can name is still checked only for its members.
  const bobSocket = [...f.io.sockets.sockets.values()].find((socket) => socket.data.actorId === "2");
  await bobSocket.join("live");
  f.checks.length = 0;
  await f.publish({ room: "live" });
  assert.deepEqual(f.checks, ["bob"]);

  // Revoked: Bob is disconnected instead of receiving the next publish.
  await afterMarker(f, 2, bob.client);
  f.sessions.delete("bob");
  const received = bob.received.length;
  const disconnected = arrival(bob.client, "disconnect");
  await f.publish({ workspaceId: 7 });
  await disconnected;
  assert.equal(bob.received.length, received);
});

test("revalidation never syncs profiles, and one actor's logins share a room lookup", async (t) => {
  let roomLookups = 0;
  const audiences = createAudienceContributors();
  audiences.register({
    id: "test.memberships",
    resolveActorsScopes(actorIds) {
      roomLookups += 1;
      return scopesByActor(actorIds, () => [{ kind: "workspace", id: 7 }]);
    }
  });
  const f = await signedInSockets(t, { audiences });
  f.sessions.set("alice-laptop", "1").set("alice-phone", "1");
  const laptop = await f.connect("alice-laptop");
  const phone = await f.connect("alice-phone");
  assert.deepEqual(f.profileSyncs.sort(), ["alice-laptop", "alice-phone"], "Connecting signs in as usual");

  f.profileSyncs.length = 0;
  roomLookups = 0;
  const reached = [arrival(laptop.client, "item.changed"), arrival(phone.client, "item.changed")];
  await f.publish({ workspaceId: 7 });
  await Promise.all(reached);
  assert.deepEqual(f.profileSyncs, []);
  assert.equal(roomLookups, 1, "Both logins are Alice, so one publish looks up her rooms once");
});

test("a workspace event checks only its members' logins, asking about the 10 or 200 other actors once and only about its room", async (t) => {
  const members = new Set(["1", "2"]);
  const lookups = [];
  const audiences = createAudienceContributors();
  audiences.register({
    id: "test.memberships",
    // It answers every scope of each actor, asked about some or not: realtime keeps only the rooms it asked about.
    resolveActorsScopes(actorIds, question) {
      lookups.push(question ? { actors: actorIds.length, scopes: question.scopes } : { actors: actorIds.length });
      return scopesByActor(actorIds, (actorId) => [{ kind: "workspace", id: members.has(actorId) ? 7 : 8 }]);
    }
  });
  const aboutRoom = [{ kind: "workspace", id: "7" }];
  const f = await signedInSockets(t, { audiences });
  f.sessions.set("alice", "1").set("bob", "2");
  const alice = await f.connect("alice");
  const bob = await f.connect("bob");
  const outsiders = [];
  const outsiderIds = [];

  const publishes = [];
  for (const count of [10, 200]) {
    const connecting = [];
    for (let index = outsiders.length; index < count; index += 1) {
      f.sessions.set(`outsider-${index}`, String(100 + index));
      outsiderIds.push(100 + index);
      connecting.push(f.connect(`outsider-${index}`));
    }
    outsiders.push(...await Promise.all(connecting));

    f.checks.length = 0;
    lookups.length = 0;
    const reached = [arrival(alice.client, "item.changed"), arrival(bob.client, "item.changed")];
    await f.publish({ workspaceId: 7 });
    await Promise.all(reached);
    publishes.push({ checks: [...f.checks].sort(), lookups: [...lookups] });
  }
  assert.deepEqual(publishes, [
    { checks: ["alice", "bob"], lookups: [{ actors: 2 }, { actors: 10, scopes: aboutRoom }] },
    { checks: ["alice", "bob"], lookups: [{ actors: 2 }, { actors: 200, scopes: aboutRoom }] }
  ], "Only the members' logins are checked and their rooms looked up; the others are asked about workspace 7 only, in one question");

  // Events on one connection arrive in order, so no outsider received the publishes.
  const markers = outsiders.map(({ client }) => arrival(client, "marker"));
  await f.publish({ userIds: outsiderIds }, "marker");
  await Promise.all(markers);
  assert.equal(outsiders.every(({ received }) => received.length === 0), true);

  // Granted: an outsider joins the very next publish, through the same single question; only its rooms are then looked up.
  members.add("105");
  f.checks.length = 0;
  lookups.length = 0;
  const granted = arrival(outsiders[5].client, "item.changed");
  await f.publish({ workspaceId: 7 });
  await granted;
  assert.deepEqual(f.checks.sort(), ["alice", "bob", "outsider-5"]);
  assert.deepEqual(lookups, [{ actors: 2 }, { actors: 200, scopes: aboutRoom }, { actors: 1 }]);
});

test("a user event asks about the other actors only for the user's room, and a contributor of no user rooms reads nothing", async (t) => {
  const reads = [];
  const audiences = createAudienceContributors();
  audiences.register({
    id: "test.memberships",
    // As workspaces-core's contributor: it names workspace rooms only, so a question about other scopes reads nothing.
    resolveActorsScopes(actorIds, question) {
      const scopes = question?.scopes;
      reads.push(scopes ? { actors: actorIds.length, scopes } : { actors: actorIds.length });
      if (scopes && !scopes.some((scope) => scope.kind === "workspace")) return new Map();
      return scopesByActor(actorIds, () => [{ kind: "workspace", id: 7 }]);
    }
  });
  const f = await signedInSockets(t, { audiences });
  f.sessions.set("alice", "1").set("bob", "2").set("carol", "3");
  const alice = await f.connect("alice");
  await f.connect("bob");
  await f.connect("carol");

  f.checks.length = 0;
  reads.length = 0;
  const reached = arrival(alice.client, "item.changed");
  await f.publish({ userId: 1 });
  await reached;
  assert.deepEqual(f.checks, ["alice"]);
  assert.deepEqual(reads, [{ actors: 1 }, { actors: 2, scopes: [{ kind: "user", id: "1" }] }],
    "Alice's rooms are looked up for her check; Bob and Carol are asked only about user 1's room");
});

test("a login whose session needs refreshing is dropped and refused until the client refreshes", async (t) => {
  const f = await signedInSockets(t, { requireAuthentication: false });
  f.sessions.set("alice", "1");
  const alice = await f.connect("alice");

  f.expired.add("alice");
  const disconnected = arrival(alice.client, "disconnect");
  await f.publish({ userId: 1 });
  assert.equal((await disconnected)[0], "io server disconnect");
  assert.equal(alice.received.length, 0);

  // Even with sign-in optional, the handshake refuses instead of connecting
  // without Alice's rooms, so the client refreshes and reconnects.
  const again = connect(f.url, { transports: ["websocket"], extraHeaders: { Cookie: "session=alice" }, reconnection: false });
  t.after(() => again.disconnect());
  const [refused] = await arrival(again, "connect_error");
  assert.equal(refused.data.code, "SESSION_REFRESH_REQUIRED");

  f.expired.delete("alice");
  again.connect();
  await arrival(again, "connect");
  assert.deepEqual(f.sessionRefreshes, [], "A socket never lets the provider refresh a session it cannot store");
});

test("idle socket sessions are revalidated without an application event, once per login", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const tab = () => ({
    data: { actorId: "1" }, handshake: { headers: {} }, request: { headers: {}, socket: {} }, conn: {},
    disconnect() { this.connected = false; }, connected: true
  });
  const sockets = [tab(), tab()];
  const io = { emit() {}, to() {}, on() {}, off() {}, sockets: { sockets: new Map(sockets.map((socket, index) => [`s${index}`, socket])) } };
  let checks = 0;
  let options = null;
  const delivery = createRealtimeDelivery({ io, logger, audiences: createAudienceContributors(), authService: {
    realtime: { requireAuthentication: true },
    async authenticateRequest(_request, passOptions) {
      checks += 1;
      options = passOptions;
      return { authenticated: false };
    }
  } });
  t.after(() => delivery.stop());
  delivery.start();
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sockets.map((socket) => socket.connected), [false, false]);
  assert.equal(checks, 1, "Identical handshakes share one check per pass");
  assert.deepEqual(options, { syncProfile: false, refreshSession: false });
});

test("delivery failures never reject a committed mutation and room unions emit once", async () => {
  const warnings = [];
  const io = { emit() { throw new Error("transport down"); }, to() { throw new Error("transport down"); } };
  const delivery = createRealtimeDelivery({
    io,
    logger: { debug() {}, warn(details, message) { warnings.push({ details, message }); } },
    audiences: createAudienceContributors()
  });
  await assert.doesNotReject(delivery.handle(event));
  await assert.doesNotReject(delivery.handle({ ...event, realtime: { ...event.realtime, payload: "invalid" } }));
  const failed = "Realtime delivery failed; the domain mutation remains successful.";
  assert.deepEqual(warnings, [
    { details: { socketEvent: "conversation.changed", error: "transport down" }, message: failed },
    { details: { socketEvent: "conversation.changed", error: "Realtime event payload must be an object when provided." }, message: failed }
  ]);

  const emitted = [];
  const union = createRealtimeDelivery({ logger, audiences: createAudienceContributors(), io: {
    emit() { assert.fail("a room audience is no broadcast"); },
    to(rooms) { return { emit: (name) => emitted.push({ rooms, name }) }; }
  } });
  await union.handle({ type: "entity.changed", realtime: { event: "item.changed",
    audience: [{ userId: 1 }, { userIds: [1, "2"] }, { room: "user:2" }, "all_users", { rooms: ["users", "user:1"] }] } });
  assert.deepEqual(emitted, [{ rooms: ["user:1", "user:2", "users"], name: "item.changed" }],
    "overlapping audiences emit once, to the union of their rooms");
});

test("Redis peer deliveries authorize the receiving server's sockets without rebroadcasting", async () => {
  const delivered = [];
  const peerHandlers = new Map();
  const socket = {
    connected: true, data: { actorId: "2" }, handshake: { headers: {} }, request: { headers: {}, socket: {} }, conn: {},
    rooms: new Set(["users", "user:2"]),
    disconnect() { this.connected = false; },
    emit(name, payload) { delivered.push({ name, payload }); }
  };
  let allowed = false;
  const authService = {
    realtime: { requireAuthentication: true, authorizeEvent: () => allowed },
    async authenticateRequest() { return { authenticated: true, actor: { id: "2" } }; }
  };
  const peer = createRealtimeDelivery({ logger, authService, audiences: createAudienceContributors(), io: {
    emit() { assert.fail("must authorize individual sockets"); }, to() {},
    sockets: { sockets: new Map([["peer-socket", socket]]) },
    on(name, handler) { peerHandlers.set(name, handler); },
    off(name) { peerHandlers.delete(name); },
    serverSideEmit() { assert.fail("must not rebroadcast a received event"); }
  } });
  const pending = [];
  const origin = createRealtimeDelivery({ logger, authService, audiences: createAudienceContributors(), io: {
    emit() {}, to() {}, sockets: { sockets: new Map() }, on() {}, off() {},
    serverSideEmit(name, envelope) { pending.push(peerHandlers.get(name)(structuredClone(envelope))); }
  } });
  peer.start({ redisConfigured: true });
  origin.start({ redisConfigured: true });
  try {
    await origin.handle(event);
    await Promise.all(pending);
    assert.equal(delivered.length, 0);
    allowed = true;
    await origin.handle(event);
    await Promise.all(pending);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].payload.conversationLogPatch.text, "private answer");
  } finally {
    origin.stop();
    peer.stop();
  }
});
