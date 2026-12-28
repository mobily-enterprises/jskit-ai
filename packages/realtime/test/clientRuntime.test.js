import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import { Server } from "socket.io";

import { createSocketIoClient, disconnectSocketIoClient, reconnectSocketIoClient } from "../src/client/runtime.js";
import { attachSocketConnectionRecovery } from "../src/client/connectionRecovery.js";
import { closeSocketIoServer, createSocketIoServer } from "../src/server/runtime.js";

test("createSocketIoClient calls connect with fixed socket path and WebSocket only", () => {
  const calls = [];
  const socket = {
    id: "socket-1"
  };
  const connect = (...args) => {
    calls.push(args);
    return socket;
  };

  const created = createSocketIoClient({
    url: " https://example.com ",
    options: {
      path: "realtime",
      transports: ["polling", "websocket"],
      withCredentials: true
    },
    connect
  });

  assert.equal(created, socket);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [
    "https://example.com",
    {
      path: "/socket.io",
      transports: ["websocket"],
      withCredentials: true
    }
  ]);
});

test("createSocketIoClient supports url-less connection with fixed socket path", () => {
  const calls = [];
  const connect = (...args) => {
    calls.push(args);
    return {
      id: "socket-2"
    };
  };

  createSocketIoClient({
    options: {
      path: "ws"
    },
    connect
  });

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [
    {
      path: "/socket.io",
      transports: ["websocket"]
    }
  ]);
});

test("disconnectSocketIoClient calls socket.disconnect when available", () => {
  let disconnected = false;
  disconnectSocketIoClient({
    disconnect() {
      disconnected = true;
    }
  });
  assert.equal(disconnected, true);
});

function prepareNothing() {}

// Moves the mocked clock, then lets a retry that fired finish awaiting its prepare step.
async function advance(t, milliseconds) {
  t.mock.timers.tick(milliseconds);
  await new Promise((resolve) => setImmediate(resolve));
}

function recoverySocket(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const socket = Object.assign(new EventEmitter(), {
    active: false,
    connected: false,
    connect: t.mock.fn(),
    io: { reconnection: () => true }
  });
  const detach = attachSocketConnectionRecovery(socket, { prepareReconnect: prepareNothing });
  t.after(detach);
  return { socket, detach };
}

test("server disconnect recovery backs off middleware rejection and resets after connection", async (t) => {
  const { socket } = recoverySocket(t);
  socket.emit("disconnect", "io server disconnect");
  for (const [index, delay] of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000].entries()) {
    await advance(t, delay - 1);
    assert.equal(socket.connect.mock.callCount(), index);
    await advance(t, 1);
    assert.equal(socket.connect.mock.callCount(), index + 1);
    socket.emit("connect_error", new Error("Authentication required"));
  }
  socket.connected = true;
  socket.emit("connect");
  await advance(t, 30_000);
  assert.equal(socket.connect.mock.callCount(), 7);
  socket.connected = false;
  socket.emit("disconnect", "io server disconnect");
  await advance(t, 1_000);
  assert.equal(socket.connect.mock.callCount(), 8);
});

test("recovery runs its prepare step, such as a session refresh, before reconnecting", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const socket = Object.assign(new EventEmitter(), {
    active: false,
    connected: false,
    connect: t.mock.fn(),
    io: { reconnection: () => true }
  });
  let finishPreparing;
  const prepareReconnect = t.mock.fn(() => new Promise((resolve) => { finishPreparing = resolve; }));
  t.after(attachSocketConnectionRecovery(socket, { prepareReconnect }));

  socket.emit("connect_error", new Error("Session refresh required."));
  t.mock.timers.tick(1_000);
  assert.equal(prepareReconnect.mock.callCount(), 1);
  assert.equal(socket.connect.mock.callCount(), 0, "The handshake waits for the refreshed session");
  finishPreparing();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(socket.connect.mock.callCount(), 1);
});

test("recovery leaves transport retries and intentional disconnects to Socket.IO", async (t) => {
  const { socket, detach } = recoverySocket(t);
  socket.active = true;
  socket.emit("disconnect", "transport close");
  socket.emit("connect_error", new Error("Temporary transport error"));
  await advance(t, 30_000);
  assert.equal(socket.connect.mock.callCount(), 0);
  socket.active = false;
  socket.emit("disconnect", "io server disconnect");
  socket.emit("disconnect", "io client disconnect");
  await advance(t, 30_000);
  assert.equal(socket.connect.mock.callCount(), 0);
  socket.emit("disconnect", "io server disconnect");
  detach();
  await advance(t, 30_000);
  assert.equal(socket.connect.mock.callCount(), 0);
  assert.equal(socket.eventNames().length, 0);
});

test("recovery respects reconnection disabled at startup or while a retry is pending", async (t) => {
  const { socket } = recoverySocket(t);
  const client = createSocketIoClient({ options: { autoConnect: false, reconnection: false } });
  socket.io = client.io;
  t.after(() => client.disconnect());
  socket.emit("disconnect", "io server disconnect");
  socket.emit("connect_error", new Error("Rejected"));
  await advance(t, 30_000);
  assert.equal(socket.connect.mock.callCount(), 0);
  socket.io.reconnection(true);
  socket.emit("connect_error", new Error("Rejected"));
  socket.io.reconnection(false);
  await advance(t, 30_000);
  assert.equal(socket.connect.mock.callCount(), 0);
});

test("hidden or offline pages resume recovery when available and remove their listeners on teardown", async (t) => {
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  const document = Object.assign(new EventTarget(), { hidden: true });
  const window = Object.assign(new EventTarget(), { navigator: { onLine: true } });
  globalThis.document = document;
  globalThis.window = window;
  t.after(() => {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  });
  const { socket, detach } = recoverySocket(t);
  socket.emit("disconnect", "io server disconnect");
  await advance(t, 30_000);
  assert.equal(socket.connect.mock.callCount(), 0);
  document.hidden = false;
  window.navigator.onLine = false;
  document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(socket.connect.mock.callCount(), 0);
  window.navigator.onLine = true;
  window.dispatchEvent(new Event("online"));
  assert.equal(socket.connect.mock.callCount(), 1);
  socket.emit("connect_error", new Error("Temporary failure"));
  detach();
  window.dispatchEvent(new Event("online"));
  document.dispatchEvent(new Event("visibilitychange"));
  await advance(t, 30_000);
  assert.equal(socket.connect.mock.callCount(), 1);
});

test("a real server-forced disconnect reconnects through a fresh authenticated handshake", async (t) => {
  // Recovery's 1 s and 2 s backoff runs on the mocked clock (the test above proves its delays); the sockets and their
  // handshakes are real.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const http = createServer();
  const io = new Server(http);
  let handshakes = 0;
  io.use((_socket, next) => {
    handshakes += 1;
    if (handshakes === 2) return next(new Error("Temporary authentication lookup failure"));
    next();
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const client = createSocketIoClient({ url: `http://127.0.0.1:${http.address().port}` });
  const detach = attachSocketConnectionRecovery(client, { prepareReconnect: prepareNothing });
  t.after(async () => {
    detach();
    client.disconnect();
    await new Promise((resolve) => io.close(resolve));
  });
  await once(client, "connect", { signal: AbortSignal.timeout(5_000) });
  const before = client.id;
  const disconnected = once(client, "disconnect");
  io.sockets.sockets.get(before).disconnect(true);
  assert.equal((await disconnected)[0], "io server disconnect");
  assert.equal(client.active, false);
  const refused = once(client, "connect_error", { signal: AbortSignal.timeout(5_000) });
  await advance(t, 1_000);
  assert.equal((await refused)[0].message, "Temporary authentication lookup failure");
  assert.equal(handshakes, 2);
  const reconnected = once(client, "connect", { signal: AbortSignal.timeout(5_000) });
  await advance(t, 2_000);
  await reconnected;
  assert.equal(handshakes, 3);
  assert.notEqual(client.id, before);
});

test("reconnect now opens a fresh transport while Socket.IO waits out its backoff delay", async (t) => {
  const http = createServer();
  const io = new Server(http);
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const client = createSocketIoClient({
    url: `http://127.0.0.1:${http.address().port}`,
    options: { randomizationFactor: 0, reconnectionDelay: 60_000, reconnectionDelayMax: 60_000 }
  });
  t.after(async () => {
    client.disconnect();
    await new Promise((resolve) => io.close(resolve));
  });
  await once(client, "connect", { signal: AbortSignal.timeout(5_000) });
  const disconnected = once(client, "disconnect");
  io.sockets.sockets.get(client.id).conn.close();
  assert.equal((await disconnected)[0], "transport close");
  assert.equal(client.active, true);
  client.connect();
  // jskit-test: fixed-wait - the window in which plain connect() must open no transport, its 60 s backoff still running
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(client.connected, false, "plain connect() waits for the 60 s backoff");
  const connected = once(client, "connect", { signal: AbortSignal.timeout(5_000) });
  reconnectSocketIoClient(client);
  await connected;
  assert.equal(client.connected, true);
});

/**
 * A JSKIT realtime server on the port given (a free one for 0). It records the address of every HTTP request and
 * upgrade that reaches it, the line a request log records, the application's own or a proxy's in front of it.
 * @param {number} port
 * @param {string[]} addresses
 */
async function recordingRealtimeServer(port, addresses) {
  const http = createServer();
  const io = createSocketIoServer({ httpServer: http });
  // Recorded as the server sends them, not by an 'upgrade' listener, which realtime would take for a route of the app's.
  const emit = http.emit;
  http.emit = function recordAddress(event, request, ...rest) {
    if (event === "request" || event === "upgrade") addresses.push(request.url);
    return emit.call(this, event, request, ...rest);
  };
  http.listen(port, "127.0.0.1");
  await once(http, "listening");
  let closing = null;
  return {
    port: http.address().port,
    close() {
      closing ??= (async () => {
        await closeSocketIoServer(io);
        http.closeAllConnections();
        await new Promise((resolve) => http.close(resolve));
      })();
      return closing;
    }
  };
}

/**
 * Asserts that no address carries an Engine.IO session id and that every one went to Socket.IO by WebSocket.
 * @param {string[]} addresses
 * @param {string[]} sessionIds
 */
function assertNoSessionIdIn(addresses, sessionIds) {
  assert.ok(addresses.length > 0);
  const leaking = addresses.filter((address) =>
    /[?&]sid=/u.test(address) || sessionIds.some((sessionId) => address.includes(sessionId)));
  assert.deepEqual(leaking, []);
  for (const address of addresses) {
    assert.match(address, /^\/socket\.io\/\?EIO=4&transport=websocket(?:&|$)/u, address);
  }
}

test("the client connects, and reconnects to a restarted server, by WebSocket only: no address carries its session id", { timeout: 10_000 }, async (t) => {
  const addresses = [];
  const first = await recordingRealtimeServer(0, addresses);
  let second = null;
  const client = createSocketIoClient({ url: `http://127.0.0.1:${first.port}`,
    options: { randomizationFactor: 0, reconnectionDelay: 100, reconnectionDelayMax: 200 } });
  t.after(async () => {
    client.disconnect();
    await second?.close();
    await first.close();
  });
  await once(client, "connect", { signal: AbortSignal.timeout(4_000) });
  const sessionIds = [client.io.engine.id];
  assertNoSessionIdIn(addresses, sessionIds);
  assert.equal(client.io.engine.transport.name, "websocket");
  // A release: the server goes away, Socket.IO's reconnection fails while nothing listens, then the new one answers.
  const disconnected = once(client, "disconnect");
  // Not events.once(), which rejects on the "error" the manager also emits for each failed attempt.
  const failedAttempt = new Promise((resolve) => client.io.once("reconnect_error", resolve));
  await first.close();
  assert.equal((await disconnected)[0], "transport close");
  assert.match(String((await failedAttempt)?.message), /websocket error/u);
  assert.equal(client.connected, false);
  second = await recordingRealtimeServer(first.port, addresses);
  await once(client, "connect", { signal: AbortSignal.timeout(4_000) });
  sessionIds.push(client.io.engine.id);
  assert.equal(client.io.engine.transport.name, "websocket");
  assert.notEqual(sessionIds[1], sessionIds[0]);
  assert.ok(addresses.length >= 2, addresses.join(" "));
  assertNoSessionIdIn(addresses, sessionIds);
});

test("a page that wakes mid-backoff reconnects now unless the app disconnected on purpose", (t) => {
  const previousDocument = globalThis.document;
  const document = Object.assign(new EventTarget(), { hidden: false });
  globalThis.document = document;
  t.after(() => {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  });
  const { socket } = recoverySocket(t);
  socket.disconnect = t.mock.fn(() => { socket.active = false; });
  socket.active = true;
  socket.emit("disconnect", "transport close");
  document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(socket.disconnect.mock.callCount(), 1);
  assert.equal(socket.connect.mock.callCount(), 1);
  socket.emit("disconnect", "io client disconnect");
  document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(socket.connect.mock.callCount(), 1);
});
