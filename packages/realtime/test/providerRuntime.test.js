import assert from "node:assert/strict";
import { createServer, get } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { createCapabilityRuntime, defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { EventProvider } from "@jskit-ai/kernel/server/runtime";
import { createEntityChangedActionEvent } from "@jskit-ai/kernel/server/actions";
import { CLIENT_APP_CONFIG_GLOBAL_KEY, setClientAppConfig } from "../../kernel/client/appConfig.js";
import { RealtimeClientProvider, resolveRealtimeClientConfig } from "../src/client/RealtimeClientProvider.js";
import { RealtimeProvider } from "../src/server/RealtimeProvider.js";
import { createSocketIoClient } from "../src/client/runtime.js";
import {
  createAudienceContributors,
  registerSocketAudienceBootstrap,
  resolveAudienceTargets,
  revalidateSocket
} from "../src/server/realtimeAudience.js";
import { createRealtimeCapability } from "../src/server/realtimeCapability.js";
import { createRealtimeDelivery } from "../src/server/realtimeDelivery.js";
import { RealtimeAudienceScopeFeature } from "../src/server/RealtimeAudienceScopeFeature.js";
import { createSystemContext, isJobContext } from "../../resource-runtime/src/server/contexts.js";
import { attachDeferredAuthService, createDeferredAuthService } from "../../auth-core/src/server/deferredAuthService.js";

const logger = Object.freeze({ debug() {}, info() {}, warn() {}, error() {} });

async function connectionRequestFixture(t, authService = null, audienceContributor = null) {
  const http = createServer();
  const connections = [];
  const clients = [];
  let realtime;
  const probe = defineProvider({ id: "test.connection.request", requires: { realtime: "runtime.realtime" },
    setup(dependencies) {
      realtime = dependencies.realtime;
      if (audienceContributor) realtime.registerAudienceContributor(audienceContributor);
      return {};
    } });
  const runtime = createCapabilityRuntime({ providers: [EventProvider, RealtimeProvider, probe], inputs: {
    "runtime.config": {}, "runtime.env": { APP_ENV: "test" }, "runtime.fastify": { server: http }, "runtime.logger": logger,
    ...(authService ? { "auth.service": authService } : {})
  } });
  await runtime.start();
  const release = realtime.onConnection(connection => { connections.push(connection); });
  t.after(async () => {
    for (const client of clients) client.disconnect();
    release();
    await runtime.shutdown();
    // The HTTP server belongs to this fixture, as Fastify's belongs to Fastify.
    http.closeAllConnections();
    await new Promise((resolve) => http.close(resolve));
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const url = `http://127.0.0.1:${http.address().port}`;
  return {
    url,
    async connect() {
      const client = createSocketIoClient({ url, options: { transports: ["websocket"], autoConnect: false,
        reconnection: false, extraHeaders: { Cookie: "session=fixture-session", Origin: url } } });
      clients.push(client);
      const connected = once(client, "connect", { signal: AbortSignal.timeout(5_000) });
      client.connect();
      await connected;
      return { client, connection: connections.at(-1) };
    }
  };
}

test("connection request access preserves the local handshake without weakening authenticate", async t => {
  const f = await connectionRequestFixture(t);
  const { client, connection } = await f.connect();
  const request = await connection.readRequest();
  assert.deepEqual(request.cookies, { session: "fixture-session" });
  assert.equal(request.headers.host, new URL(f.url).host);
  assert.equal(request.headers.origin, f.url);
  assert.equal(request.socket.remoteAddress, "127.0.0.1");
  assert.equal(Object.hasOwn(request, "user"), false);
  await assert.rejects(connection.authenticate(), { statusCode: 401 });
  assert.equal(client.connected, true, "The host may still authorize a local request itself");
  request.headers.origin = "https://forged.invalid";
  request.cookies.session = "forged";
  request.user = { id: "42" };
  const next = await connection.readRequest();
  assert.equal(next.headers.origin, f.url);
  assert.equal(next.cookies.session, "fixture-session");
  assert.equal(Object.hasOwn(next, "user"), false);
  const disconnected = once(connection.socket, "disconnect", { signal: AbortSignal.timeout(5_000) });
  client.disconnect();
  await disconnected;
  await assert.rejects(connection.readRequest(), { statusCode: 401 });
});

test("connection request access revalidates required hosted sessions and retires changed actors", async t => {
  const sessions = new Map();
  const reads = [];
  const f = await connectionRequestFixture(t, {
    realtime: { requireAuthentication: true },
    async authenticateRequest(request) {
      reads.push(request.cookies.session);
      const actor = sessions.get(request.cookies.session);
      return { authenticated: Boolean(actor), actor };
    }
  });
  for (const nextActor of [null, { id: "43" }]) {
    sessions.set("fixture-session", { id: "42", label: "Current actor" });
    const { client, connection } = await f.connect();
    assert.deepEqual((await connection.readRequest()).user, { id: "42", label: "Current actor" });
    assert.equal((await connection.authenticate()).user.id, "42");
    sessions.set("fixture-session", nextActor);
    const disconnected = once(client, "disconnect", { signal: AbortSignal.timeout(5_000) });
    await assert.rejects(connection.readRequest(), { statusCode: 401 });
    await disconnected;
    assert.equal(connection.socket.connected, false);
  }
  // Each round: the handshake, readRequest, authenticate and the refused readRequest each read the session once.
  assert.deepEqual(reads, Array(8).fill("fixture-session"), "Every request facility call rechecks the current session, once");
});

test("a connection listener that returns neither a cleanup function nor nothing, or throws, is warned about and holds no socket", () => {
  const warnings = [];
  const handlers = new Map();
  const io = { on(name, handler) { handlers.set(name, handler); }, off(name) { handlers.delete(name); }, sockets: { sockets: new Map() } };
  const realtime = createRealtimeCapability({ io, logger: { ...logger, warn: (details, message) => warnings.push({ details, message }) },
    authService: null, events: null, appRoot: null, audienceScope: null, redis: {}, database: null, takeTicket: () => null });
  const cleanups = [];
  const answers = { number: () => 42, throws: () => { throw new Error("listener broke"); }, cleanup: () => () => cleanups.push("cleanup") };
  const stop = realtime.onConnection(({ socket }) => answers[socket.id]());
  const sockets = Object.keys(answers).map((id) => ({ id, listening: [], on(name) { this.listening.push(name); }, off() {} }));
  for (const socket of sockets) handlers.get("connection")(socket);
  assert.deepEqual(warnings, [
    { details: { error: "Realtime connection listeners must return a cleanup function or undefined." }, message: "Realtime connection listener failed." },
    { details: { error: "listener broke" }, message: "Realtime connection listener failed." }
  ]);
  assert.deepEqual(sockets.map(({ listening }) => listening), [[], [], ["disconnect"]],
    "only the listener that returned its cleanup holds its socket until it disconnects");
  stop();
  assert.deepEqual(cleanups, ["cleanup"]);
  assert.equal(handlers.has("connection"), false);
});

test("RealtimeProvider joins the rooms a registered audience contributor names", async t => {
  const f = await connectionRequestFixture(t, {
    async authenticateRequest() { return { authenticated: true, actor: { id: "42" } }; }
  }, {
    id: "test.memberships",
    resolveActorsScopes: (actorIds) => new Map(actorIds.map((actorId) => [
      actorId,
      [{ kind: "workspace_user", workspaceId: "7", userId: actorId }]
    ]))
  });
  const { connection } = await f.connect();
  assert.equal((await connection.readRequest()).user.id, "42");
  assert.equal(connection.socket.rooms.has("workspace:7:user:42"), true);
  assert.equal(connection.socket.rooms.has("user:42"), true);
});

test("RealtimeProvider waits for authentication boot before accessing the auth service", async () => {
  // The deferred service throws when read before its boot attaches it, which would fail the start.
  const authService = createDeferredAuthService();
  let realtime = null;
  const probe = defineProvider({ id: "test.deferred.auth.probe", requires: { value: "runtime.realtime" },
    setup({ value }) {
      realtime = value;
      return {};
    } });
  const authProvider = defineProvider({
    id: "test.deferred.auth",
    provides: { authService: "auth.service" },
    setup() { return { authService }; },
    boot() {
      attachDeferredAuthService(authService, {
        realtime: { requireAuthentication: true },
        async authenticateRequest() { return { authenticated: false, actor: null }; }
      });
    }
  });
  const runtime = createCapabilityRuntime({
    inputs: {
      "runtime.config": {}, "runtime.env": { APP_ENV: "test" },
      "runtime.fastify": { server: createServer() }, "runtime.logger": logger
    },
    providers: [EventProvider, RealtimeProvider, authProvider, probe]
  });
  try {
    await runtime.start();
    assert.equal(realtime.diagnostics().authenticationRequired, true, "the attached service's realtime policy, read after its boot");
  } finally {
    await runtime.shutdown();
  }
});

test("RealtimeProvider shutdown closes only Socket.IO and leaves the shared HTTP server to its owner", async (t) => {
  const http = createServer();
  const held = new Set();
  // Another route's open WebSocket on the same server (a terminal or Preview).
  http.on("upgrade", (request, socket) => {
    if (request.url.startsWith("/socket.io/")) return;
    held.add(socket);
    socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
  });
  const runtime = createCapabilityRuntime({ providers: [EventProvider, RealtimeProvider], inputs: {
    "runtime.config": { realtime: { upgradePaths: ["/terminal"] } }, "runtime.env": { APP_ENV: "test" },
    "runtime.fastify": { server: http }, "runtime.logger": logger
  } });
  await runtime.start();
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const clients = [];
  let stopping = null;
  t.after(async () => {
    for (const client of clients) client.disconnect();
    for (const socket of held) socket.destroy();
    await stopping;
    http.closeAllConnections();
    await new Promise((resolve) => http.close(resolve));
  });
  const url = `http://127.0.0.1:${http.address().port}`;
  const other = await new Promise((resolve, reject) => {
    const request = get(`${url}/terminal`, { headers: { Connection: "Upgrade", Upgrade: "websocket" } });
    request.on("error", reject);
    request.on("upgrade", (_response, socket) => resolve(socket));
  });
  const client = createSocketIoClient({ url, options: { transports: ["websocket"], reconnection: false } });
  clients.push(client);
  await once(client, "connect", { signal: AbortSignal.timeout(5_000) });
  const disconnected = once(client, "disconnect", { signal: AbortSignal.timeout(5_000) });

  stopping = runtime.shutdown();
  let giveUp;
  const outcome = await Promise.race([
    stopping.then(() => "stopped"),
    new Promise((resolve) => { giveUp = setTimeout(() => resolve("waiting for the HTTP server"), 1_000); })
  ]);
  clearTimeout(giveUp);
  assert.equal(outcome, "stopped", "another route's open connection must not hold realtime shutdown");
  // A stopping server ends the transport, as Server#close() does, so the
  // browser's own Socket.IO reconnection reaches the next server. A server
  // disconnect ("io server disconnect") would switch that reconnection off.
  assert.equal((await disconnected)[0], "transport close");
  assert.equal(http.listening, true, "the HTTP server's owner closes it");
  assert.equal(other.destroyed, false, "realtime leaves other routes' connections to their owners");

  // Socket.IO refuses new connections until the owner closes the server.
  const late = createSocketIoClient({ url, options: { reconnection: false } });
  clients.push(late);
  await once(late, "connect_error", { signal: AbortSignal.timeout(5_000) });
  assert.equal(late.connected, false);
});

function createIoDouble() {
  const emitted = [];
  return {
    emitted,
    emit(eventName, payload) { emitted.push({ room: null, eventName, payload }); },
    to(room) {
      return {
        emit(eventName, payload) { emitted.push({ room, eventName, payload }); }
      };
    }
  };
}

test("RealtimeProvider assembles an event-driven runtime capability", async () => {
  let events = null;
  let realtime = null;
  const probe = defineProvider({
    id: "test.realtime.probe",
    requires: { eventsCapability: "runtime.events", realtimeCapability: "runtime.realtime" },
    setup({ eventsCapability, realtimeCapability }) {
      events = eventsCapability;
      realtime = realtimeCapability;
      return {};
    }
  });
  const fastify = { server: createServer() };
  const runtime = createCapabilityRuntime({
    inputs: {
      "runtime.config": {},
      "runtime.env": { APP_ENV: "test" },
      "runtime.fastify": fastify,
      "runtime.logger": logger
    },
    providers: [EventProvider, RealtimeProvider, probe]
  });

  await runtime.start();
  assert.deepEqual(events.diagnostics().listenerIds, ["runtime.realtime.delivery", "runtime.realtime.logins-ended"]);
  assert.equal(typeof realtime.diagnostics, "function");
  assert.equal(realtime.diagnostics().redisConfigured, false);
  await runtime.shutdown();
});

test("JSKIT_REALTIME_DEBUG turns delivery debug lines on or off over config.realtime.debug, and an unknown value falls back", async (t) => {
  // Each case: the env value, config.realtime.debug, and whether a delivery writes its debug line.
  for (const [envValue, configDebug, debugEnabled] of [
    [undefined, undefined, false],
    [undefined, true, true],
    [undefined, "on", true],
    [" Yes ", false, true],
    ["1", undefined, true],
    ["off", true, false],
    ["0", "true", false],
    ["sometimes", true, true],
    ["sometimes", undefined, false]
  ]) {
    const lines = [];
    let events = null;
    const probe = defineProvider({ id: "test.realtime.debug.probe", requires: { eventsCapability: "runtime.events", realtime: "runtime.realtime" },
      setup({ eventsCapability }) {
        events = eventsCapability;
        return {};
      } });
    const http = createServer();
    t.after(() => new Promise((resolve) => http.close(() => resolve())));
    const runtime = createCapabilityRuntime({ providers: [EventProvider, RealtimeProvider, probe], inputs: {
      "runtime.config": configDebug === undefined ? {} : { realtime: { debug: configDebug } },
      "runtime.env": { APP_ENV: "test", ...(envValue === undefined ? {} : { JSKIT_REALTIME_DEBUG: envValue }) },
      "runtime.fastify": { server: http },
      "runtime.logger": { ...logger, info: (_details, message) => lines.push(message) }
    } });
    await runtime.start();
    try {
      await events.publish({ type: "entity.changed", realtime: { event: "things.changed", audience: "all_clients" } });
    } finally {
      await runtime.shutdown();
    }
    assert.deepEqual(lines, debugEnabled ? ["Realtime delivered an action event."] : [],
      JSON.stringify({ JSKIT_REALTIME_DEBUG: envValue, debug: configDebug }));
  }
});

test("realtime delivery sends explicit action events to their selected rooms", async () => {
  const io = createIoDouble();
  const delivery = createRealtimeDelivery({ io, logger, audiences: createAudienceContributors() });
  await delivery.handle({
    type: "entity.changed",
    source: "workspace",
    entity: "settings",
    operation: "updated",
    entityId: "11",
    scope: { kind: "workspace", id: "11" },
    realtime: {
      event: "workspace.settings.changed",
      audience: "event_scope",
      payload: { workspaceSlug: "acme" }
    }
  });

  assert.deepEqual(io.emitted, [{
    room: ["workspace:11"],
    eventName: "workspace.settings.changed",
    payload: {
      workspaceSlug: "acme",
      type: "entity.changed",
      source: "workspace",
      entity: "settings",
      operation: "updated",
      entityId: "11",
      scope: { kind: "workspace", id: "11" }
    }
  }]);
  assert.equal(Object.hasOwn(io.emitted[0].payload, "realtime"), false);
});

test("realtime event_scope delivery never widens an undeliverable scope to every user", async () => {
  const io = createIoDouble();
  const warnings = [];
  const delivery = createRealtimeDelivery({
    io,
    logger: { ...logger, warn: (details) => warnings.push(details) },
    audiences: createAudienceContributors()
  });
  const scopes = [undefined, { kind: "scope", id: "11" }, { kind: "public" }, { kind: "user" }];
  for (const scope of scopes) {
    await delivery.handle({
      type: "entity.changed",
      source: "crud",
      entity: "record",
      operation: "updated",
      entityId: "5",
      ...(scope ? { scope } : {}),
      realtime: { event: "things.record.changed", audience: "event_scope" }
    });
  }

  assert.deepEqual(io.emitted, []);
  assert.deepEqual(warnings, scopes.map((scope) => ({ audience: "event_scope", scope: scope || null })));
});

test("realtime delivery warns and continues when an event's scope is null", async () => {
  const io = createIoDouble();
  const warnings = [];
  const delivery = createRealtimeDelivery({
    io,
    logger: { ...logger, warn: (details, message) => warnings.push({ details, message }) },
    audiences: createAudienceContributors()
  });
  await delivery.handle({
    type: "entity.changed",
    source: "crud",
    entity: "record",
    operation: "updated",
    entityId: "5",
    scope: null,
    realtime: { event: "things.record.changed", audience: ["all_workspace_users", "event_scope", "all_users"] }
  });

  assert.deepEqual(warnings, [
    {
      details: { audience: "all_workspace_users", scope: null },
      message: "Realtime audience requires a workspace scope."
    },
    {
      details: { audience: "event_scope", scope: null },
      message: "Realtime event_scope audience has no deliverable scope."
    }
  ]);
  assert.deepEqual(io.emitted.map((entry) => entry.room), [["users"]]);
});

test("realtime audiences reach the acting user, named workspace users, and warn about an unknown preset", async () => {
  const warnings = [];
  const dependencies = { logger: { ...logger, warn: (details, message) => warnings.push({ details, message }) }, audienceScope: null };
  const event = { type: "entity.changed", actorId: 42, realtime: { event: "things.changed" } };
  assert.deepEqual(await resolveAudienceTargets("actor_user", event, dependencies), { broadcastAllClients: false, rooms: ["user:42"] });
  assert.deepEqual(await resolveAudienceTargets({ preset: "Actor_User" }, event, dependencies),
    { broadcastAllClients: false, rooms: ["user:42"] });
  assert.deepEqual(await resolveAudienceTargets("actor_user", { ...event, actorId: null }, dependencies),
    { broadcastAllClients: false, rooms: [] }, "an event with no actor reaches nobody");
  assert.deepEqual(await resolveAudienceTargets([
    { workspaceUser: { workspaceId: 7, userId: "42" } },
    { workspaceUsers: [{ workspaceId: "7", userId: 43 }, { workspaceId: "8" }, { userId: "44" }, "workspace:9", null] },
    { workspaceUser: { workspaceId: "7", userId: "42" } }
  ], event, dependencies), { broadcastAllClients: false, rooms: ["workspace:7:user:42", "workspace:7:user:43"] },
  "each complete workspace user, once; an entry missing its workspace or user reaches nobody");
  assert.deepEqual(warnings, []);
  assert.deepEqual(await resolveAudienceTargets(["everyone", { preset: "all_users" }], event, dependencies),
    { broadcastAllClients: false, rooms: ["users"] });
  assert.deepEqual(warnings, [{ details: { audience: "everyone" }, message: "Realtime ignored an unknown audience preset." }]);
});

test("realtime delivery reaches an audience's users, read once per event in the event's own scope", async () => {
  const io = createIoDouble();
  const { audienceScope } = await RealtimeAudienceScopeFeature.setup({
    actionCatalogue: { register() {} },
    resourceRuntime: { declareSystemScope: (feature, systemScope) => (reason) => createSystemContext({ feature, systemScope, reason }) }
  }, {});
  const delivery = createRealtimeDelivery({ io, logger, audiences: createAudienceContributors(), audienceScope });
  const reads = [];
  const audience = {
    preset: "none",
    async audienceUsers({ event, options }) {
      reads.push({ entityId: event.entityId, options });
      return ["55", 56, null, "55"];
    }
  };
  await delivery.handle({
    type: "entity.changed",
    source: "workspace",
    entity: "invite",
    operation: "created",
    entityId: "91",
    scope: { kind: "workspace", id: "11" },
    realtime: { event: "users.bootstrap.changed", audience }
  });
  assert.equal(io.emitted.length, 1);
  assert.deepEqual(io.emitted[0].room, ["user:55", "user:56"]);
  assert.equal(Object.hasOwn(io.emitted[0].payload, "realtime"), false);
  assert.equal(reads.length, 1);
  assert.equal(reads[0].entityId, "91");
  assert.deepEqual(reads[0].options.context.scopeValues, { workspaceId: "11" });
  assert.equal(isJobContext(reads[0].options.context), true, "a context derived from the feature's system scope");
  assert.match(reads[0].options.context.jobReason, /^realtime\.audience-scope: /u);

  const scopes = [
    [{ kind: "workspace_user", workspaceId: "11", userId: "7" }, { workspaceId: "11", userId: "7" }],
    [{ kind: "workspace", id: "11", userId: "7" }, { workspaceId: "11", userId: "7" }],
    [{ kind: "user", id: "7" }, { userId: "7" }]
  ];
  for (const [scope, scopeValues] of scopes) {
    await delivery.handle({ type: "entity.changed", entityId: "91", scope, realtime: { event: "users.bootstrap.changed", audience } });
    assert.deepEqual(reads.at(-1).options.context.scopeValues, scopeValues);
  }
  await delivery.handle({ type: "entity.changed", entityId: "91", realtime: { event: "users.bootstrap.changed", audience } });
  assert.deepEqual(reads.at(-1).options, {}, "An event without a scope reads with no context");

  // A customer's or a public surface's event is scoped globally, with the workspace the request resolved as the
  // scope's workspaceId, which the framework sets: it reads there. The payload never chooses the scope: one naming
  // another workspace (an input id it copied) neither widens nor moves the read.
  const payloadScopes = [
    [{ kind: "global", id: null, workspaceId: "11" }, { workspaceId: "11" }],
    [{ kind: "global", id: null }, null],
    [null, null],
    [{ kind: "workspace", id: "11" }, { workspaceId: "11" }],
    [{ kind: "user", id: "7" }, { userId: "7" }]
  ];
  for (const [scope, scopeValues] of payloadScopes) {
    await delivery.handle({ type: "entity.changed", entityId: "91", ...(scope ? { scope } : {}),
      realtime: { event: "users.bootstrap.changed", audience, payload: { workspaceId: "12" } } });
    assert.deepEqual(reads.at(-1).options.context?.scopeValues ?? null, scopeValues);
  }
  assert.equal(reads.some(({ options }) => options.context?.scopeValues?.workspaceId === "12"), false);
  const delivered = io.emitted.length;
  await delivery.handle({ type: "entity.changed", entityId: "91", scope: { kind: "global", id: null },
    realtime: { event: "users.bootstrap.changed", audience: "all_workspace_users", payload: { workspaceId: "12" } } });
  assert.equal(io.emitted.slice(delivered).some(({ room }) => [room].flat().includes("workspace:12")), false);
});

test("without realtime.audience-scope an audience built when its action ran is refused at publish, and logged", async () => {
  const io = createIoDouble();
  const errors = [];
  const delivery = createRealtimeDelivery({
    io,
    logger: { ...logger, error: (details, message) => errors.push({ details, message }) },
    audiences: createAudienceContributors(),
    audienceScope: null
  });
  let reads = 0;
  const scoped = { preset: "event_scope", async audienceUsers() { reads += 1; return ["55"]; } };
  const publicOnly = { publicTablesOnly: true, async audienceUsers() { reads += 1; return ["56"]; } };
  await delivery.handle({ type: "entity.changed", entityId: "91", scope: { kind: "workspace", id: "11" },
    realtime: { event: "users.bootstrap.changed", audience: [scoped, publicOnly] } });
  assert.equal(reads, 1, "only the audience that reads public tables reads");
  assert.deepEqual(io.emitted.map((entry) => entry.room), [["workspace:11", "user:56"]]);
  assert.equal(errors.length, 1);
  assert.deepEqual(errors[0].details, { socketEvent: "users.bootstrap.changed", entityId: "91" });
  assert.match(errors[0].message, /needs realtime\.audience-scope: register RealtimeAudienceScopeFeature/u);
});

test("an audience entry whose read fails is logged as an error and skipped; the event still reaches the other rooms", async () => {
  const io = createIoDouble();
  const errors = [];
  const delivery = createRealtimeDelivery({
    io,
    logger: { ...logger, error: (details, message) => errors.push({ details, message }) },
    audiences: createAudienceContributors()
  });
  const failing = { preset: "event_scope", publicTablesOnly: true, async audienceUsers() { throw new Error("owner API down"); } };
  const reading = { publicTablesOnly: true, async audienceUsers() { return ["55"]; } };
  await delivery.handle({ type: "entity.changed", entityId: "91", scope: { kind: "workspace", id: "11" },
    realtime: { event: "users.bootstrap.changed", audience: [failing, reading, { userId: "56" }] } });
  assert.deepEqual(io.emitted.map((entry) => entry.room), [["workspace:11", "user:55", "user:56"]]);
  assert.deepEqual(errors, [{
    details: { socketEvent: "users.bootstrap.changed", entityId: "91", error: "owner API down" },
    message: "Realtime audienceUsers failed; the event still reaches the audience's other rooms."
  }]);
});

test("realtime refuses to boot when an action's events read their audience in a scope no feature provides", async (t) => {
  const audienceUsers = async () => [];
  const actionsWith = (audience) => ({ listDefinitions: () => [{ id: "notes.create", events: [createEntityChangedActionEvent({
    source: "notes", entity: "note", operation: "created", entityId: 1, realtime: { event: "notes.changed", audience }
  })] }] });
  const boot = async (inputs) => {
    const http = createServer();
    t.after(() => new Promise((resolve) => http.close(() => resolve())));
    const runtime = createCapabilityRuntime({ providers: [EventProvider, RealtimeProvider], inputs: {
      "runtime.config": {}, "runtime.env": { APP_ENV: "test" }, "runtime.fastify": { server: http }, "runtime.logger": logger, ...inputs
    } });
    await runtime.start();
    await runtime.shutdown();
  };
  await assert.rejects(boot({ "runtime.actions": actionsWith(["event_scope", { audienceUsers }]) }),
    /Realtime events of notes\.create read their audience with audienceUsers .*register RealtimeAudienceScopeFeature/u);
  await boot({ "runtime.actions": actionsWith({ audienceUsers, publicTablesOnly: true }) });
  await boot({ "runtime.actions": actionsWith(() => ({ audienceUsers })) });
  await boot({ "runtime.actions": actionsWith({ audienceUsers }), "realtime.audience-scope": {} });
});

test("socket audience bootstrap authenticates explicitly and joins contributed scope rooms", async () => {
  const audiences = createAudienceContributors();
  audiences.register({
    id: "test.memberships",
    async resolveActorsScopes(actorIds) {
      assert.deepEqual(actorIds, ["9"]);
      return new Map([["9", [11, 12].flatMap((workspaceId) => [
        { kind: "workspace", id: workspaceId },
        { kind: "workspace_user", workspaceId, userId: "9" }
      ])]]);
    }
  });
  let connectionHandler = null;
  let authenticationMiddleware = null;
  const io = {
    on(eventName, handler) {
      if (eventName === "connection") connectionHandler = handler;
    },
    use(handler) {
      authenticationMiddleware = handler;
    }
  };
  const authenticateCalls = [];
  registerSocketAudienceBootstrap({
    io,
    logger,
    authService: {
      async authenticateRequest(input) {
        authenticateCalls.push(input);
        return { authenticated: true, actor: { id: 9 } };
      }
    },
    audiences
  });
  const joinedRooms = [];
  const socket = {
    handshake: { headers: {
      cookie: "session=abc123; theme=dark", host: "127.0.0.1:3100",
      origin: "https://127.0.0.1:3100", "x-forwarded-proto": "https"
    } },
    request: { headers: {}, socket: { remoteAddress: "127.0.0.1", encrypted: true } },
    data: {},
    join(room) { joinedRooms.push(room); }
  };
  const handshakeErrors = [];
  await authenticationMiddleware(socket, (error) => handshakeErrors.push(error));
  assert.deepEqual(handshakeErrors, [undefined]);
  await connectionHandler(socket);
  assert.deepEqual(authenticateCalls, [{
    cookies: { session: "abc123", theme: "dark" },
    headers: {
      host: "127.0.0.1:3100", origin: "https://127.0.0.1:3100", "x-forwarded-proto": "https"
    },
    socket: { remoteAddress: "127.0.0.1", encrypted: true }
  }]);
  assert.equal(socket.data.actorId, "9");
  assert.deepEqual(joinedRooms, [
    "clients", "users", "user:9",
    "workspace:11", "workspace:11:user:9",
    "workspace:12", "workspace:12:user:9"
  ]);
});

test("socket revalidation leaves only the contributed rooms the actor lost", async () => {
  let memberships = [11, 12];
  const audiences = createAudienceContributors();
  audiences.register({
    id: "test.memberships",
    resolveActorsScopes: (actorIds) => new Map(actorIds.map((actorId) => [
      actorId,
      memberships.map((id) => ({ kind: "workspace", id }))
    ]))
  });
  assert.throws(() => audiences.register({ id: "test.memberships", resolveActorsScopes() {} }), /already registered/);
  assert.throws(() => audiences.register({ id: "test.other" }), /requires resolveActorsScopes/);
  const rooms = new Set(["clients", "users", "user:9", "workspace:legacy-app-room"]);
  const socket = {
    data: {},
    rooms,
    disconnect() { assert.fail("The same actor must stay connected."); },
    async join(room) { rooms.add(room); },
    async leave(room) { rooms.delete(room); }
  };
  const authService = {
    async authenticateRequest() {
      return { authenticated: true, actor: { id: 9 } };
    }
  };

  await revalidateSocket({ socket, authService, audiences, request: {} });
  assert.deepEqual(socket.data.contributedRooms, ["workspace:11", "workspace:12"]);

  memberships = [12];
  const actor = await revalidateSocket({ socket, authService, audiences, request: {} });
  assert.equal(actor.id, "9");
  assert.deepEqual([...rooms].sort(), [
    "clients", "user:9", "users", "workspace:12", "workspace:legacy-app-room"
  ]);
  assert.deepEqual(socket.data.contributedRooms, ["workspace:12"]);
});

test("socket audience bootstrap rejects unauthenticated handshakes when the auth service requires them", async () => {
  let connectionHandler = null;
  let authenticationMiddleware = null;
  const io = {
    on(eventName, handler) {
      if (eventName === "connection") connectionHandler = handler;
    },
    use(handler) {
      authenticationMiddleware = handler;
    }
  };
  registerSocketAudienceBootstrap({
    io,
    logger,
    audiences: createAudienceContributors(),
    authService: {
      realtime: { requireAuthentication: true },
      async authenticateRequest(request) {
        return request.cookies.session === "valid"
          ? { authenticated: true, actor: { id: 17 } }
          : { authenticated: false, actor: null };
      }
    }
  });

  const rejected = [];
  await authenticationMiddleware({
    data: {},
    handshake: { headers: { cookie: "session=invalid" } },
    request: { headers: {}, socket: {} },
    conn: {}
  }, (error) => rejected.push(error));
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].data.code, "AUTHENTICATION_REQUIRED");

  const socket = {
    data: {},
    handshake: { headers: { cookie: "session=valid" } },
    request: { headers: {}, socket: {} },
    conn: {},
    join(room) {
      this.joinedRooms ||= [];
      this.joinedRooms.push(room);
    }
  };
  let acceptedError = "not-called";
  await authenticationMiddleware(socket, (error) => {
    acceptedError = error;
  });
  assert.equal(acceptedError, undefined);
  await connectionHandler(socket);
  assert.equal(socket.data.actorId, "17");
  assert.deepEqual(socket.joinedRooms, ["clients", "users", "user:17"]);
});

async function startRealtimeClient(t, { mobile = null, appConfig = {} } = {}) {
  const registrations = new Map();
  const provided = new Map();
  let realtime = null;
  const probe = defineProvider({
    id: "test.realtime.client.probe",
    requires: { value: "client.realtime" },
    setup({ value }) {
      realtime = value;
      return {};
    }
  });
  const inputs = {
    "client.components": {
      register(id, component) {
        registrations.set(id, component);
      }
    },
    "client.env": {},
    "client.logger": logger,
    "client.vue": {
      provide(id, value) {
        provided.set(id, value);
      }
    }
  };
  if (mobile) {
    inputs["client.mobile"] = mobile;
  }
  const previousAppConfig = globalThis[CLIENT_APP_CONFIG_GLOBAL_KEY];
  // The provider's Socket.IO client connects as it is made (autoConnect): the app config's own option keeps it closed.
  setClientAppConfig({ ...appConfig, realtimeClient: { options: { autoConnect: false } } });
  const runtime = createCapabilityRuntime({
    inputs,
    providers: [RealtimeClientProvider, probe]
  });
  t.after(async () => {
    await runtime.shutdown();
    if (previousAppConfig === undefined) delete globalThis[CLIENT_APP_CONFIG_GLOBAL_KEY];
    else globalThis[CLIENT_APP_CONFIG_GLOBAL_KEY] = previousAppConfig;
  });
  await runtime.start();
  // In Node there is no page to connect back to: a URL-less socket would look up the host "undefined", and the
  // Capacitor URL is whatever listens on 127.0.0.1:3000.
  assert.equal(realtime.socket.active, false, "The client provider opened a connection from the test.");
  return { provided, realtime, registrations };
}

test("RealtimeClientProvider publishes one explicit client capability", async (t) => {
  const fixture = await startRealtimeClient(t);
  assert.deepEqual(Object.keys(fixture.realtime).sort(), [
    "config", "dispose", "initialize", "onServedClientBuild", "setBeforeReconnect", "setHandshakeAuth", "socket"
  ]);
  assert.equal(fixture.realtime.config.url, "");
  assert.equal(fixture.registrations.has("realtime.web.connection.indicator"), true);
  assert.equal(
    fixture.provided.get("jskit.realtime.runtime.client.socket"),
    fixture.realtime.socket
  );
});

for (const [name, available, expectedUrl] of [
  ["uses the configured API URL inside Capacitor", true, "http://127.0.0.1:3000"],
  ["keeps web socket connections URL-less outside Capacitor", false, ""]
]) {
  test(`RealtimeClientProvider ${name}`, async (t) => {
    const fixture = await startRealtimeClient(t, {
      mobile: { adapter: { available } },
      appConfig: { mobile: { enabled: true, apiBaseUrl: "http://127.0.0.1:3000" } }
    });
    assert.equal(fixture.realtime.config.url, expectedUrl);
  });
}

test("resolveRealtimeClientConfig takes realtimeClient.url first, and debug from VITE_REALTIME_DEBUG, then realtimeClient, then realtime", (t) => {
  const previousAppConfig = globalThis[CLIENT_APP_CONFIG_GLOBAL_KEY];
  t.after(() => {
    if (previousAppConfig === undefined) delete globalThis[CLIENT_APP_CONFIG_GLOBAL_KEY];
    else globalThis[CLIENT_APP_CONFIG_GLOBAL_KEY] = previousAppConfig;
  });
  const mobile = { enabled: true, apiBaseUrl: "http://127.0.0.1:3000" };
  const insideCapacitor = { adapter: { available: true } };
  for (const [appConfig, capabilities, url] of [
    [{ mobile, realtimeClient: { url: " https://realtime.example " } }, { mobile: insideCapacitor }, "https://realtime.example"],
    [{ mobile }, { mobile: insideCapacitor }, "http://127.0.0.1:3000"],
    [{ mobile }, { mobile: { adapter: { available: false } } }, ""],
    [{ mobile: { ...mobile, enabled: false } }, { mobile: insideCapacitor }, ""]
  ]) {
    setClientAppConfig(appConfig);
    assert.equal(resolveRealtimeClientConfig(capabilities).url, url, JSON.stringify({ appConfig, capabilities }));
  }
  for (const [appConfig, env, debugEnabled] of [
    [{}, {}, false],
    [{ realtime: { debug: true } }, {}, true],
    [{ realtimeClient: { debug: false }, realtime: { debug: true } }, {}, false],
    [{ realtimeClient: { debug: true }, realtime: { debug: false } }, {}, true],
    [{ realtimeClient: { debug: true } }, { VITE_REALTIME_DEBUG: "0" }, false],
    [{ realtimeClient: { debug: false }, realtime: { debug: false } }, { VITE_REALTIME_DEBUG: "1" }, true],
    [{ realtime: { debug: true } }, { VITE_REALTIME_DEBUG: "" }, false]
  ]) {
    setClientAppConfig(appConfig);
    assert.equal(resolveRealtimeClientConfig({ env }).debugEnabled, debugEnabled, JSON.stringify({ appConfig, env }));
  }
});
