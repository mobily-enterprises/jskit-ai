import { Server as SocketIoServer } from "socket.io";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { toRequestPathname } from "@jskit-ai/kernel/shared/surface/paths";

const SOCKET_IO_PATH = "/socket.io";
// Long-polling names the connection's Engine.IO session id in every request's address after its handshake (sid=), which
// a request log keeps and which anyone who reads it could poll for that connection's events while it lives (OWASP ZAP
// rule 3, Session ID in URL). A WebSocket carries it inside the connection. Polling's requests must also all reach the
// server copy that opened the session; a WebSocket is one connection.
const SOCKET_IO_TRANSPORTS = Object.freeze(["websocket"]);
// The name the realtime guide, the realtime-application pattern and its .env.example give.
const REDIS_URL_ENV_KEY = "REALTIME_REDIS_URL";
const REDIS_NAMESPACE_ENV_KEY = "REDIS_NAMESPACE";

/** @param {import("@jskit-ai/kernel/server/types").RuntimeFastify | null} fastify */
function registerSocketIoUpgradeHandoff(fastify) {
  // readable-check: allow method-probe - input validation: a host that hands over only its HTTP server ({ server }) has no addHook()
  if (typeof fastify?.addHook !== "function") return;
  fastify.addHook("onRequest", async (request, reply) => {
    if (request?.ws !== true) return;
    if (toRequestPathname(request?.raw?.url || request?.url) !== SOCKET_IO_PATH) return;
    // The WebSocket plugin also routes this upgrade through Fastify. Leave it
    // to Socket.IO instead of letting Fastify's missing-route response close it.
    reply.hijack();
  });
}

function resolveHttpServer({ httpServer = null, fastify = null } = {}) {
  if (httpServer && typeof httpServer === "object") {
    return httpServer;
  }
  if (fastify && typeof fastify === "object" && fastify.server && typeof fastify.server === "object") {
    return fastify.server;
  }
  throw new Error("createSocketIoServer requires httpServer or fastify.server.");
}

/**
 * @param {object} [options]
 * @param {import("node:http").Server | null} [options.httpServer] The HTTP server to attach to; Fastify's when absent.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeFastify | null} [options.fastify]
 * @param {Partial<import("socket.io").ServerOptions>} [options.options] Socket.IO's options; its path (/socket.io) and
 *   transports (WebSocket only) are fixed.
 * @param {typeof SocketIoServer} [options.ServerCtor]
 */
function createSocketIoServer({
  httpServer = null,
  fastify = null,
  options = {},
  ServerCtor = SocketIoServer
} = {}) {
  // readable-check: allow method-probe - input validation: a caller may pass its own Socket.IO Server class
  if (typeof ServerCtor !== "function") {
    throw new Error("createSocketIoServer requires a valid socket.io Server constructor.");
  }

  const server = resolveHttpServer({
    httpServer,
    fastify
  });
  const normalizedOptions = {
    // Application WebSocket routes may still be authorizing their upgrades.
    destroyUpgrade: false,
    ...options,
    path: SOCKET_IO_PATH,
    transports: [...SOCKET_IO_TRANSPORTS]
  };
  registerSocketIoUpgradeHandoff(fastify);
  const io = new ServerCtor(server, normalizedOptions);
  addEngineHeaders(io);
  closeConnectionsAtPreClose(fastify, io);
  return io;
}

/**
 * Fastify's close waits for every connection before its onClose hooks, where the installed runtime stops every feature,
 * realtime among them: an open page's WebSocket held the close until the page went away (mobilynet's restart of
 * 1 Dec 2026 ran out its 75 s deadline so). At preClose, before the server's close, Socket.IO refuses its new requests
 * and closes its clients' transports, so each page reconnects to the next server; realtime's stop closes the rest at
 * its shutdown (closeSocketIoServer).
 * @param {import("@jskit-ai/kernel/server/types").RuntimeFastify | null} fastify
 * @param {import("socket.io").Server} io
 */
function closeConnectionsAtPreClose(fastify, io) {
  // readable-check: allow method-probe - input validation: a host that hands over only its HTTP server ({ server }) has no addHook()
  if (typeof fastify?.addHook !== "function") return;
  fastify.addHook("preClose", async () => closeSocketIoConnections(io));
}

/**
 * Engine.IO answers on the HTTP server itself, outside Fastify's hooks, so its answers miss the security headers every
 * other answer gets (kernel registerSecurityHeaders). Taking WebSocket only, it answers a request for anything else,
 * such as a long-polling handshake, with a 400 refusal. Each answer gets nosniff, so no browser reads it as another
 * type, and the Cache-Control the kernel gives API answers (OWASP ZAP rule 10015 asks for all three).
 * @param {import("socket.io").Server} io
 */
function addEngineHeaders(io) {
  if (!io?.engine) return;
  // Engine.IO's middlewares run first for every request, an upgrade included (whose 101 answer then carries them too),
  // before it checks the transport, and its refusals keep the headers set here.
  io.engine.use((_request, response, next) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    next();
  });
}

/**
 * Refuses Socket.IO's new requests and closes its clients' transports; running it again closes nothing more.
 * @param {import("socket.io").Server} io
 */
function closeSocketIoConnections(io) {
  if (!io?.engine) return;
  io.engine.use((_request, _response, next) => next(new Error("Realtime has shut down.")));
  io.engine.close();
}

// Socket.IO runs on an HTTP server its caller owns (Fastify's, for the
// provider), which also carries other routes' WebSockets and streams.
// Server#close() would close that server and wait for every one of them, so
// close only Socket.IO's part: refuse its new requests, then close its engine
// and adapter. The server's owner closes the server. Closing the engine ends
// each client's transport, as Server#close() does, so browsers reconnect to
// the next server through Socket.IO's own reconnection.
async function closeSocketIoServer(io) {
  if (!io?.engine) {
    return;
  }
  closeSocketIoConnections(io);
  await io.sockets.adapter.close();
}

/** @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} env */
function resolveRealtimeRedisUrl(env) {
  return normalizeText(env[REDIS_URL_ENV_KEY]);
}

/** @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} env */
function resolveRealtimeRedisNamespace(env) {
  return normalizeText(env[REDIS_NAMESPACE_ENV_KEY]);
}

/**
 * How many clients the Socket.IO engine holds, or null before it is attached.
 * @param {import("socket.io").Server} io
 */
function countConnectedClients(io) {
  return Number.isInteger(Number(io.engine?.clientsCount)) ? Number(io.engine.clientsCount) : null;
}

function buildSocketIoRedisAdapterKey(redisNamespace = "") {
  const normalizedRedisNamespace = normalizeText(redisNamespace).replace(/:+$/g, "");
  if (!normalizedRedisNamespace) {
    return "";
  }
  return `${normalizedRedisNamespace}:socket.io`;
}

/**
 * @param {import("socket.io").Server} io
 * @param {object} options
 * @param {string} [options.redisUrl]
 * @param {string} [options.redisNamespace]
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} options.logger Warned when a Redis connection fails.
 * @param {typeof import("@socket.io/redis-adapter").createAdapter} [options.createRedisAdapter]
 * @param {typeof import("redis").createClient} [options.createRedisConnection]
 */
async function configureSocketIoRedisAdapter(
  io,
  {
    redisUrl = "",
    redisNamespace = "",
    logger,
    createRedisAdapter,
    createRedisConnection
  }
) {
  const normalizedRedisUrl = normalizeText(redisUrl);
  const adapterKey = buildSocketIoRedisAdapterKey(redisNamespace);
  if (!normalizedRedisUrl) {
    return Object.freeze({
      enabled: false,
      redisUrl: "",
      redisNamespace: "",
      adapterKey: "",
      pubClient: null,
      subClient: null
    });
  }
  // Redis and its Socket.IO adapter, about 500 modules, load only for a server that uses them.
  const connectRedis = createRedisConnection || (await import("redis")).createClient;
  const adaptToRedis = createRedisAdapter || (await import("@socket.io/redis-adapter")).createAdapter;
  const pubClient = connectRedis({
    url: normalizedRedisUrl
  });
  const subClient = pubClient.duplicate();
  const reportError = (error) => logger.warn({ error: String(error?.message || error) }, "Realtime Redis connection failed.");
  pubClient.on("error", reportError);
  subClient.on("error", reportError);
  const publish = pubClient.publish.bind(pubClient);
  // The Socket.IO adapter does not await Redis publish promises.
  pubClient.publish = async (...args) => {
    try {
      return await publish(...args);
    } catch (error) {
      reportError(error);
      return 0;
    }
  };

  try {
    await pubClient.connect();
    await subClient.connect();
    const adapterOptions = adapterKey ? { key: adapterKey } : undefined;
    io.adapter(adaptToRedis(pubClient, subClient, adapterOptions));
  } catch (error) {
    await closeSocketIoRedisConnections({
      pubClient,
      subClient
    });
    throw error;
  }

  return Object.freeze({
    enabled: true,
    redisUrl: normalizedRedisUrl,
    redisNamespace: normalizeText(redisNamespace),
    adapterKey,
    pubClient,
    subClient
  });
}

/**
 * @param {object} connections
 * @param {object | null} connections.pubClient
 * @param {object | null} connections.subClient
 */
async function closeSocketIoRedisConnections({ pubClient, subClient }) {
  const connections = [subClient, pubClient];
  for (const connection of connections) {
    if (!connection) {
      continue;
    }
    // readable-check: allow method-probe - platform object: a Redis client closes with quit(), or with disconnect() where it has no quit()
    if (typeof connection.quit === "function") {
      try {
        await connection.quit();
      } catch {}
      continue;
    }
    // readable-check: allow method-probe - platform object: a Redis client closes with quit(), or with disconnect() where it has no quit()
    if (typeof connection.disconnect === "function") {
      try {
        await connection.disconnect();
      } catch {}
    }
  }
}

export {
  createSocketIoServer,
  closeSocketIoServer,
  REDIS_URL_ENV_KEY,
  REDIS_NAMESPACE_ENV_KEY,
  resolveRealtimeRedisUrl,
  resolveRealtimeRedisNamespace,
  configureSocketIoRedisAdapter,
  closeSocketIoRedisConnections,
  countConnectedClients
};
