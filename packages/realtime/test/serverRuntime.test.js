import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, get } from "node:http";
import test from "node:test";
import { io as connectSocketIo } from "socket.io-client";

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
  const httpServer = {
    id: "http-server"
  };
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
    path: "/socket.io",
    transports: ["websocket"],
    cors: {
      origin: "*"
    }
  });
});

test("createSocketIoServer hands only its own Fastify WebSocket upgrades to Socket.IO", async () => {
  const server = {};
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
  const realtime = createSocketIoServer({ httpServer: server });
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
  for (const [pathname, status] of [["/allowed", 101], ["/denied", 403]]) {
    const response = await new Promise((resolve, reject) => {
      const request = get(`${origin}${pathname}`, {
        headers: { Connection: "Upgrade", Upgrade: "websocket" }
      });
      request.on("error", reject);
      request.on("response", (reply) => { reply.resume(); resolve(reply.statusCode); });
      request.on("upgrade", (reply, socket) => { socket.destroy(); resolve(reply.statusCode); });
    });
    assert.equal(response, status);
  }
  client = connectSocketIo(origin, { transports: ["websocket"], reconnection: false });
  await once(client, "connect");
  assert.equal(client.connected, true, "Socket.IO still owns its own upgrade route");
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

test("createSocketIoServer falls back to fastify.server", () => {
  const fastifyServer = {
    id: "fastify-server"
  };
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

test("closeSocketIoServer is a no-op without a Socket.IO engine", async () => {
  await closeSocketIoServer(null);
  await closeSocketIoServer({});
  assert.equal(true, true);
});

test("closeSocketIoServer swallows ERR_SERVER_NOT_RUNNING", async () => {
  const io = {
    close(done) {
      const error = new Error("Server is not running.");
      error.code = "ERR_SERVER_NOT_RUNNING";
      done(error);
    }
  };

  await closeSocketIoServer(io);
  assert.equal(true, true);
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
