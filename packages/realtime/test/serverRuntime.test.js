import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, get } from "node:http";
import { connect } from "node:net";
import test from "node:test";
import fastifyWebSocket from "@fastify/websocket";
import Fastify from "fastify";
import { io as connectSocketIo } from "socket.io-client";
import { resolveSecurityHeaders } from "@jskit-ai/kernel/server/http";

import {
  REDIS_URL_ENV_KEY,
  REDIS_NAMESPACE_ENV_KEY,
  createSocketIoServer,
  closeSocketIoServer,
  resolveRealtimeRedisUrl,
  resolveRealtimeRedisNamespace,
  configureSocketIoRedisAdapter,
  closeSocketIoRedisConnections
} from "../src/server/runtime.js";

test("createSocketIoServer uses provided http server and fixed socket path", () => {
  const httpServer = createServer();
  const calls = [];
  class FakeServer {
    constructor(server, options) {
      calls.push({
        server,
        options
      });
    }
  }

  createSocketIoServer({
    httpServer,
    options: {
      path: "ws",
      transports: ["polling", "websocket"],
      cors: {
        origin: "*"
      }
    },
    ServerCtor: FakeServer
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].server, httpServer);
  assert.deepEqual(calls[0].options, {
    destroyUpgrade: false,
    destroyUpgradeTimeout: 30_000,
    path: "/socket.io",
    transports: ["websocket"],
    cors: {
      origin: "*"
    }
  });
});

test("createSocketIoServer hands only its own Fastify WebSocket upgrades to Socket.IO", async () => {
  const server = createServer();
  const events = [];
  let handoff;
  const fastify = {
    server,
    addHook(name, handler) {
      // The other hook closes Socket.IO's connections at preClose (serverClose.test.js).
      if (name === "preClose") return events.push("preClose");
      assert.equal(name, "onRequest");
      handoff = handler;
      events.push("handoff");
    }
  };
  class FakeServer {
    constructor(httpServer) {
      assert.equal(httpServer, server);
      events.push("socket.io");
    }
  }
  createSocketIoServer({ fastify, ServerCtor: FakeServer });
  assert.deepEqual(events, ["handoff", "socket.io", "preClose"]);
  for (const [request, expected] of [
    [{ ws: true, raw: { url: "/socket.io/?EIO=4&transport=websocket" } }, true],
    [{ ws: true, url: "/socket.io" }, true],
    [{ ws: false, raw: { url: "/socket.io/" } }, false],
    [{ raw: { url: "/socket.io/" } }, false],
    [{ ws: true, raw: { url: "/socket.io-other" } }, false],
    [{ ws: true, raw: { url: "/api/conversations/planning/voice" }, url: "/socket.io" }, false],
    [{ ws: true }, false]
  ]) {
    let hijacked = false;
    await handoff(request, { hijack() { hijacked = true; } });
    assert.equal(hijacked, expected, JSON.stringify(request));
  }
});

test("realtime leaves slow application upgrades and access denials to their route owner", { timeout: 5_000 }, async (t) => {
  const server = createServer();
  const sockets = new Set();
  const timers = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("upgrade", (request, socket) => {
    if (request.url.startsWith("/socket.io/")) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      socket.end(request.url === "/allowed"
        ? "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"
        : "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    }, 1_200);
    timers.add(timer);
  });
  const realtime = createSocketIoServer({ httpServer: server, upgradePaths: ["/allowed", "/denied"] });
  let client;
  t.after(async () => {
    client?.disconnect();
    for (const timer of timers) clearTimeout(timer);
    for (const socket of sockets) socket.destroy();
    await closeSocketIoServer(realtime);
    await new Promise((resolve) => server.close(resolve));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  // Both routes answer after the same 1.2 s check, so both upgrades wait it out together.
  const statuses = await Promise.all(["/allowed", "/denied"].map((pathname) => new Promise((resolve, reject) => {
    const request = get(`${origin}${pathname}`, {
      headers: { Connection: "Upgrade", Upgrade: "websocket" }
    });
    request.on("error", reject);
    request.on("response", (reply) => { reply.resume(); resolve(reply.statusCode); });
    request.on("upgrade", (reply, socket) => { socket.destroy(); resolve(reply.statusCode); });
  })));
  assert.deepEqual(statuses, [101, 403]);
  client = connectSocketIo(origin, { transports: ["websocket"], reconnection: false });
  await once(client, "connect");
  assert.equal(client.connected, true, "Socket.IO still owns its own upgrade route");
});

const SWITCHING_PROTOCOLS = "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n";

function upgradeRequest(pathname) {
  return `GET ${pathname} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`;
}

// What the server answers a WebSocket upgrade to `pathname`, once it has closed its side of the connection.
async function sendUpgrade(port, pathname) {
  const client = connect(port, "127.0.0.1");
  client.setEncoding("utf8");
  let answer = "";
  client.on("data", (chunk) => { answer += chunk; });
  await once(client, "connect");
  client.write(upgradeRequest(pathname));
  await once(client, "end");
  client.destroy();
  return answer;
}

// Listens on a port of its own; `close()` stops realtime, then ends every connection the server still holds, an
// upgrade no one answered included, which the server's own close would wait for.
async function listenOnLoopback(server, realtime) {
  const connections = new Set();
  server.on("connection", (socket) => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: server.address().port,
    async close() {
      await closeSocketIoServer(realtime);
      for (const socket of connections) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

test("a client that resets its WebSocket upgrade to a path no route takes leaves the server running", { timeout: 5_000 }, async (t) => {
  const server = createServer((_request, response) => response.end("ok"));
  // The application's own WebSocket route, a terminal's, on a path of its own: every other upgrade it leaves alone.
  server.on("upgrade", (request, socket) => {
    if (request.url !== "/terminal") return;
    socket.on("error", () => socket.destroy());
    socket.end(SWITCHING_PROTOCOLS);
  });
  const realtime = createSocketIoServer({ httpServer: server, upgradePaths: ["/terminal"] });
  // Node takes the HTTP server's error listener off an upgrade's socket, and an unhandled 'error' ends the process.
  const uncaught = Promise.withResolvers();
  process.on("uncaughtException", uncaught.resolve);
  const { port, close } = await listenOnLoopback(server, realtime);
  t.after(async () => {
    process.off("uncaughtException", uncaught.resolve);
    await close();
  });
  for (const pathname of ["/", "/api/health"]) {
    const client = connect(port, "127.0.0.1");
    client.on("error", () => {});
    const arrived = Promise.withResolvers();
    // The client resets the connection the moment its upgrade arrives, before any listener can answer it.
    const resetOnArrival = (_request, socket) => {
      client.resetAndDestroy();
      arrived.resolve(socket);
    };
    server.prependListener("upgrade", resetOnArrival);
    await once(client, "connect");
    client.write(upgradeRequest(pathname));
    const socket = await arrived.promise;
    server.off("upgrade", resetOnArrival);
    // A close listener alone: events.once() would also listen for the socket's error, and so handle it.
    const closed = new Promise((resolve) => socket.once("close", () => resolve("closed")));
    const ended = await Promise.race([closed, uncaught.promise]);
    assert.equal(ended, "closed", `the reset upgrade to ${pathname} was an unhandled ${ended?.code || ended} instead`);
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/api/health`)).text(), "ok", "the server still answers");
  }
});

test("a WebSocket upgrade no listener takes is refused with a 404 at once, and its connection closed", { timeout: 5_000 }, async (t) => {
  const server = createServer((_request, response) => response.end("ok"));
  const realtime = createSocketIoServer({ httpServer: server });
  const { port, close } = await listenOnLoopback(server, realtime);
  let client;
  t.after(async () => {
    client?.disconnect();
    await close();
  });
  // Engine.IO takes `/socket.io/` and what lies under it only.
  for (const pathname of ["/", "/api/health", "/socket.io", "/socket.io-other"]) {
    const answer = await sendUpgrade(port, pathname);
    assert.match(answer, /^HTTP\/1\.1 404 Not Found\r\n/u, pathname);
    assert.match(answer, /\r\nX-Content-Type-Options: nosniff\r\n/u, pathname);
    assert.match(answer, /\r\nCache-Control: no-store, no-cache, must-revalidate\r\n/u, pathname);
  }
  client = connectSocketIo(`http://127.0.0.1:${port}`, { transports: ["websocket"], reconnection: false });
  await once(client, "connect", { signal: AbortSignal.timeout(4_000) });
});

test("application WebSocket routes keep the upgrades they take, however long they take to answer; one to a declared path none takes is refused after destroyUpgradeTimeout, any other at once", { timeout: 5_000 }, async (t) => {
  const destroyUpgradeTimeout = 300;
  const server = createServer((_request, response) => response.end("ok"));
  const checks = new Set();
  server.on("upgrade", (request, socket) => {
    if (request.url === "/terminal") {
      socket.end(SWITCHING_PROTOCOLS);
      return;
    }
    if (request.url.startsWith("/vnc/")) {
      // A route that checks access before it touches the socket at all: only a declared path waits for it.
      const check = setTimeout(() => {
        checks.delete(check);
        if (request.url === "/vnc/desk") socket.end(SWITCHING_PROTOCOLS);
      }, destroyUpgradeTimeout / 3);
      checks.add(check);
      return;
    }
    if (request.url !== "/screen") return;
    // A route that checks the upgrade's access first listens to the socket it takes, and answers when the check ends:
    // the timer stands in for a check that outlasts destroyUpgradeTimeout.
    socket.on("error", () => socket.destroy());
    const check = setTimeout(() => {
      checks.delete(check);
      socket.end(SWITCHING_PROTOCOLS);
    }, 3 * destroyUpgradeTimeout);
    checks.add(check);
  });
  const realtime = createSocketIoServer({ httpServer: server, options: { destroyUpgradeTimeout }, upgradePaths: ["/vnc"] });
  const { port, close } = await listenOnLoopback(server, realtime);
  let client;
  t.after(async () => {
    client?.disconnect();
    for (const check of checks) clearTimeout(check);
    await close();
  });
  const timed = async (pathname) => {
    const started = performance.now();
    return { answer: await sendUpgrade(port, pathname), elapsed: performance.now() - started };
  };
  const [terminal, screen, desk, idle, ...nobody] = await Promise.all(
    ["/terminal", "/screen", "/vnc/desk", "/vnc/idle", "/", "/socket.io", "/vnc-other"].map(timed));
  assert.match(terminal.answer, /^HTTP\/1\.1 101 /u);
  assert.match(screen.answer, /^HTTP\/1\.1 101 /u, "a route still checking its access keeps the socket it took");
  assert.match(desk.answer, /^HTTP\/1\.1 101 /u, "a declared path waits for its route's check");
  assert.match(idle.answer, /^HTTP\/1\.1 404 Not Found\r\n/u);
  assert.ok(idle.elapsed >= destroyUpgradeTimeout, "a declared path none takes waits destroyUpgradeTimeout");
  for (const [index, pathname] of ["/", "/socket.io", "/vnc-other"].entries()) {
    assert.match(nobody[index].answer, /^HTTP\/1\.1 404 Not Found\r\n/u, pathname);
    assert.ok(nobody[index].elapsed < destroyUpgradeTimeout, `${pathname} is refused at once, not held (${nobody[index].elapsed} ms)`);
  }
  client = connectSocketIo(`http://127.0.0.1:${port}`, { transports: ["websocket"], reconnection: false });
  await once(client, "connect", { signal: AbortSignal.timeout(4_000) });
});

test("an application 'upgrade' listener without upgradePaths stops the server's start, naming the setting; @fastify/websocket's needs none", { timeout: 5_000 }, async (t) => {
  const listener = () => {};
  const listening = createServer();
  listening.on("upgrade", listener);
  listening.listen(0, "127.0.0.1");
  await once(listening, "listening");
  t.after(() => new Promise((resolve) => listening.close(resolve)));
  assert.throws(() => createSocketIoServer({ httpServer: listening }), /config\.realtime\.upgradePaths/u);

  const starting = createServer();
  starting.on("upgrade", listener);
  const realtime = createSocketIoServer({ httpServer: starting });
  t.after(() => closeSocketIoServer(realtime));
  // The test runner fails a test on any uncaught error, so the server's 'listening' event is sent by hand.
  assert.throws(() => starting.emit("listening"), /config\.realtime\.upgradePaths/u, "it fails as the server starts listening");

  const fastify = Fastify();
  await fastify.register(fastifyWebSocket);
  fastify.get("/voice", { websocket: true }, (socket) => socket.close());
  const routed = createSocketIoServer({ fastify });
  t.after(async () => {
    await closeSocketIoServer(routed);
    await fastify.close();
  });
  await fastify.listen({ port: 0, host: "127.0.0.1" });
  const started = performance.now();
  assert.match(await sendUpgrade(fastify.server.address().port, "/elsewhere"), /^HTTP\/1\.1 404 /u, "Fastify answers it");
  assert.ok(performance.now() - started < 1_000);
});

test("a JSKIT realtime server takes WebSocket only: it refuses long-polling, with nosniff and no-store", { timeout: 5_000 }, async (t) => {
  const server = createServer();
  const realtime = createSocketIoServer({ httpServer: server });
  let client;
  t.after(async () => {
    client?.disconnect();
    await closeSocketIoServer(realtime);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  // A long-polling handshake would answer a session id that every later request of the session carries in its URL
  // (OWASP ZAP rule 3, Session ID in URL). Engine.IO answers its refusals on the HTTP server itself, outside Fastify's
  // hooks, so they get the headers the kernel gives API answers here.
  const polling = await fetch(`${origin}/socket.io/?EIO=4&transport=polling`);
  assert.equal(polling.status, 400);
  assert.deepEqual(await polling.json(), { code: 0, message: "Transport unknown" });
  assert.equal(polling.headers.get("x-content-type-options"), "nosniff");
  assert.equal(polling.headers.get("cache-control"), "no-store, no-cache, must-revalidate");
  const upgrade = await new Promise((resolve, reject) => {
    const request = get(`${origin}/socket.io/?EIO=4&transport=websocket`, { headers: { Connection: "Upgrade",
      Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": randomBytes(16).toString("base64") } });
    request.on("error", reject);
    request.on("response", (reply) => { reply.resume(); reject(new Error(`No upgrade: ${reply.statusCode}`)); });
    request.on("upgrade", (reply, socket) => { socket.destroy(); resolve(reply); });
  });
  assert.equal(upgrade.statusCode, 101);
  assert.equal(upgrade.headers["x-content-type-options"], "nosniff");
  assert.equal(upgrade.headers["cache-control"], "no-store, no-cache, must-revalidate");
  client = connectSocketIo(origin, { transports: ["websocket"], reconnection: false });
  await once(client, "connect", { signal: AbortSignal.timeout(4_000) });
  assert.equal(client.io.engine.transport.name, "websocket");
});

// Engine.IO answers outside Fastify's hooks: in staging and production they get the application's security headers,
// HSTS among them, as every other answer does (OWASP ZAP rule 10035 flagged the missing HSTS on a staging app).
test("in production Engine.IO's answers carry the application's security headers, HSTS among them", { timeout: 5_000 }, async (t) => {
  const server = createServer();
  const securityHeaders = resolveSecurityHeaders({ config: { securityHeaders: { frameOptions: "DENY" } }, env: { APP_ENV: "production" } });
  const realtime = createSocketIoServer({ httpServer: server, securityHeaders });
  t.after(async () => {
    await closeSocketIoServer(realtime);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const polling = await fetch(`${origin}/socket.io/?EIO=4&transport=polling`);
  assert.equal(polling.status, 400);
  await polling.arrayBuffer();
  const upgrade = await new Promise((resolve, reject) => {
    const request = get(`${origin}/socket.io/?EIO=4&transport=websocket`, { headers: { Connection: "Upgrade",
      Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": randomBytes(16).toString("base64") } });
    request.on("error", reject);
    request.on("response", (reply) => { reply.resume(); reject(new Error(`No upgrade: ${reply.statusCode}`)); });
    request.on("upgrade", (reply, socket) => { socket.destroy(); resolve(reply); });
  });
  assert.equal(upgrade.statusCode, 101);
  for (const [name, value] of securityHeaders) {
    assert.equal(polling.headers.get(name), value, `the refusal carries ${name}`);
    assert.equal(upgrade.headers[name], value, `the upgrade carries ${name}`);
  }
  assert.equal(polling.headers.get("strict-transport-security"), "max-age=31536000");
  assert.equal(polling.headers.get("x-frame-options"), "DENY");
  assert.equal(polling.headers.get("cache-control"), "no-store, no-cache, must-revalidate");
});

test("createSocketIoServer falls back to fastify.server", () => {
  const fastifyServer = createServer();
  const calls = [];
  class FakeServer {
    constructor(server) {
      calls.push(server);
    }
  }

  createSocketIoServer({
    fastify: {
      server: fastifyServer
    },
    ServerCtor: FakeServer
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0], fastifyServer);
});

test("createSocketIoServer throws when no server target is provided", () => {
  assert.throws(
    () => createSocketIoServer({ ServerCtor: class {} }),
    /requires httpServer or fastify\.server/
  );
});

test("closeSocketIoServer closes Socket.IO's own part and never the HTTP server", async () => {
  const calls = [];
  const io = {
    close() { calls.push("server.close"); },
    engine: {
      use(middleware) {
        middleware({}, {}, (error) => calls.push(`refuse:${error.message}`));
      },
      close() { calls.push("engine.close"); }
    },
    local: { disconnectSockets() { calls.push("disconnectSockets"); } },
    sockets: { adapter: { async close() { calls.push("adapter.close"); } } }
  };

  await closeSocketIoServer(io);
  assert.deepEqual(calls, ["refuse:Realtime has shut down.", "engine.close", "adapter.close"]);
});

test("closeSocketIoServer does nothing without a Socket.IO engine", async () => {
  // It closes only Socket.IO's own part: never Server#close(), which would close the HTTP server its owner closes.
  const calls = [];
  const io = { close() { calls.push("server.close"); }, sockets: { adapter: { async close() { calls.push("adapter.close"); } } } };
  assert.equal(await closeSocketIoServer(null), undefined);
  assert.equal(await closeSocketIoServer({}), undefined);
  assert.equal(await closeSocketIoServer(io), undefined);
  assert.deepEqual(calls, []);
});

test("resolveRealtimeRedisUrl reads and normalizes env URL", () => {
  assert.equal(resolveRealtimeRedisUrl({}), "");
  assert.equal(resolveRealtimeRedisUrl({ [REDIS_URL_ENV_KEY]: " redis://localhost:6379 " }), "redis://localhost:6379");
});

test("the Redis backplane is REALTIME_REDIS_URL, the name the guide and the pattern give, and not REDIS_URL", () => {
  // Before, it was REDIS_URL: an app that set the documented name stayed on the in-process adapter, and each of its
  // copies delivered events only to its own browsers.
  assert.equal(resolveRealtimeRedisUrl({ REALTIME_REDIS_URL: "redis://localhost:6379" }), "redis://localhost:6379");
  assert.equal(resolveRealtimeRedisUrl({ REDIS_URL: "redis://localhost:6379" }), "");
});

test("resolveRealtimeRedisNamespace reads and normalizes env namespace", () => {
  assert.equal(resolveRealtimeRedisNamespace({}), "");
  assert.equal(
    resolveRealtimeRedisNamespace({ [REDIS_NAMESPACE_ENV_KEY]: " app:production " }),
    "app:production"
  );
});

test("configureSocketIoRedisAdapter keeps memory mode when URL is empty", async () => {
  let adapterCalls = 0;
  const io = {
    adapter() {
      adapterCalls += 1;
    }
  };

  const result = await configureSocketIoRedisAdapter(io, {
    redisUrl: ""
  });

  assert.equal(result.enabled, false);
  assert.equal(adapterCalls, 0);
});

test("closeSocketIoRedisConnections closes both clients when present", async () => {
  const calls = [];
  const pubClient = {
    async quit() {
      calls.push("pub.quit");
    }
  };
  const subClient = {
    async quit() {
      calls.push("sub.quit");
    }
  };

  await closeSocketIoRedisConnections({
    pubClient,
    subClient
  });

  assert.deepEqual(calls, ["sub.quit", "pub.quit"]);
});

test("configureSocketIoRedisAdapter applies namespaced adapter key when redis namespace is set", async () => {
  const adapterCalls = [];
  const io = {
    adapter(adapter) {
      adapterCalls.push(adapter);
    }
  };
  const connectionCalls = [];
  const createRedisConnection = ({ url }) => {
    const client = {
      url,
      on() {},
      async publish() { throw new Error("Redis publication unavailable"); },
      async connect() {
        connectionCalls.push(`${url}:connect`);
      },
      async quit() {},
      duplicate() {
        return {
          on() {},
          async connect() {
            connectionCalls.push(`${url}:duplicate.connect`);
          },
          async quit() {}
        };
      }
    };
    return client;
  };
  const createRedisAdapter = (pubClient, subClient, options) => ({
    pubClient,
    subClient,
    options
  });

  const result = await configureSocketIoRedisAdapter(io, {
    logger: { warn() {} },
    redisUrl: "redis://localhost:6379",
    redisNamespace: "my-app:production",
    createRedisConnection,
    createRedisAdapter
  });

  assert.equal(connectionCalls.length, 2);
  assert.equal(adapterCalls.length, 1);
  assert.equal(adapterCalls[0].options?.key, "my-app:production:socket.io");
  assert.equal(result.adapterKey, "my-app:production:socket.io");
  assert.equal(result.redisNamespace, "my-app:production");
  assert.equal(await result.pubClient.publish("channel", "payload"), 0);
});
