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
const NO_STORE = "no-store, no-cache, must-revalidate";
// How long an upgrade to a path the application declared (upgradePaths) waits for its own 'upgrade' listener to take
// it: longer than an access check such a listener runs before it touches the socket. Engine.IO's default, one second,
// ended slower checks. An upgrade to any other path no listener took is refused at once, so it holds no connection.
const UNTAKEN_UPGRADE_TIMEOUT_MS = 30_000;
// What a listener that takes an upgrade's socket listens to on it: Node's `ws`, a proxy or a bridge written by hand.
const UPGRADE_SOCKET_EVENTS = Object.freeze(["close", "data", "end", "error", "readable", "timeout"]);
const UNTAKEN_UPGRADE_ANSWER = [
  "HTTP/1.1 404 Not Found",
  "Connection: close",
  "Content-Length: 0",
  "X-Content-Type-Options: nosniff",
  `Cache-Control: ${NO_STORE}`,
  "",
  ""
].join("\r\n");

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
 *   transports (WebSocket only) are fixed. `destroyUpgradeTimeout`, 30 seconds unless given, is how long an upgrade
 *   to a declared path (upgradePaths) that none of the application's 'upgrade' listeners has taken waits before
 *   realtime refuses it.
 * @param {string[]} [options.upgradePaths] The paths the application's own 'upgrade' listeners serve and may take a
 *   while to take (each `/vnc` covers `/vnc` and what lies under `/vnc/`). An upgrade to any other path that no listener
 *   took as the listeners ran is refused with a 404 at once.
 * @param {typeof SocketIoServer} [options.ServerCtor]
 * @param {ReadonlyArray<readonly [string, string]>} [options.securityHeaders] The security headers every other answer
 *   gets (kernel resolveSecurityHeaders()), which Engine.IO's answers get too.
 */
function createSocketIoServer({
  httpServer = null,
  fastify = null,
  options = {},
  ServerCtor = SocketIoServer,
  securityHeaders = [],
  upgradePaths = []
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
    // Application WebSocket routes may still be authorizing their upgrades, longer than Engine.IO's one second:
    // realtime itself refuses the upgrades no listener takes (refuseUntakenUpgrades).
    destroyUpgrade: false,
    destroyUpgradeTimeout: UNTAKEN_UPGRADE_TIMEOUT_MS,
    ...options,
    path: SOCKET_IO_PATH,
    transports: [...SOCKET_IO_TRANSPORTS]
  };
  registerSocketIoUpgradeHandoff(fastify);
  const listenersBefore = new Set(server.listeners("upgrade"));
  const io = new ServerCtor(server, normalizedOptions);
  refuseUntakenUpgrades(server, {
    socketIoListeners: server.listeners("upgrade").filter((listener) => !listenersBefore.has(listener)),
    // Engine.IO takes every upgrade whose address starts so, and only those.
    socketIoPrefix: normalizedOptions.addTrailingSlash === false ? SOCKET_IO_PATH : `${SOCKET_IO_PATH}/`,
    timeoutMs: normalizedOptions.destroyUpgradeTimeout,
    upgradePaths: declaredUpgradePaths(upgradePaths)
  });
  addEngineHeaders(io, securityHeaders);
  closeConnectionsAtPreClose(fastify, io);
  return io;
}

/**
 * Fastify's close waits for every connection before its onClose hooks, where the installed runtime stops every feature,
 * realtime among them: an open page's WebSocket held the close until the page went away (an app's restart ran out its
 * 75 s deadline so). At preClose, before the server's close, Socket.IO refuses its new requests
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
 * such as a long-polling handshake, with a 400 refusal. Each answer gets the application's security headers (in staging
 * and production HSTS among them; OWASP ZAP rule 10035), nosniff, so no browser reads it as another type, and the
 * Cache-Control the kernel gives API answers (OWASP ZAP rule 10015 asks for all three).
 * @param {import("socket.io").Server} io
 * @param {ReadonlyArray<readonly [string, string]>} securityHeaders
 */
function addEngineHeaders(io, securityHeaders) {
  if (!io?.engine) return;
  // Engine.IO's middlewares run first for every request, an upgrade included (whose 101 answer then carries them too),
  // before it checks the transport, and its refusals keep the headers set here.
  io.engine.use((_request, response, next) => {
    // Lowercase, as the kernel's list names them: an upgrade's 101 copies each name as set, so a header set under two
    // spellings would go out twice.
    for (const [name, value] of securityHeaders) response.setHeader(name, value);
    response.setHeader("x-content-type-options", "nosniff");
    response.setHeader("cache-control", NO_STORE);
    next();
  });
}

/**
 * Node hands an upgrade's socket to the server's 'upgrade' listeners without the HTTP server's error listener, and
 * destroys an upgrade itself only while the server has no such listener. Socket.IO's listener is one, and leaves the
 * upgrades of every other path to the application's WebSocket routes (destroyUpgrade: false). A socket no route took
 * then had no error listener and stayed open: a client that sent an upgrade to any other path, `/` or `/api/health`,
 * and reset its connection ended the server process with an unhandled `read ECONNRESET`, before any sign-in (the
 * class of Engine.IO's GHSA-v775-f652-7rv6, whose fix runs only with destroyUpgrade).
 *
 * Every upgrade's socket gets an error listener before any other listener runs, and one no listener takes is refused
 * with a 404 and closed: once the listeners have run, or, for a path the application declared (`upgradePaths`), as its
 * listener may still be checking access, `timeoutMs` later if none of them has taken it by then. Waiting on every path
 * let anyone hold a connection for `timeoutMs` with one upgrade (a DAST scan found it). Socket.IO's bare path
 * (`/socket.io`, which it never takes) is refused at once. A listener takes a socket by answering, ending or reading it,
 * or by listening to it; Socket.IO takes every upgrade under its path.
 * @param {import("node:http").Server} server
 * @param {object} options
 * @param {Function[]} options.socketIoListeners Socket.IO's own 'upgrade' listeners.
 * @param {string} options.socketIoPrefix The start of the addresses Socket.IO takes.
 * @param {number} options.timeoutMs
 * @param {string[]} options.upgradePaths
 */
function refuseUntakenUpgrades(server, { socketIoListeners, socketIoPrefix, timeoutMs, upgradePaths }) {
  const ownListeners = new Set(socketIoListeners);
  const guardUpgrade = (request, socket) => {
    // A socket reports its error as it is destroyed: the listener keeps a reset from reaching the process.
    socket.on("error", () => socket.destroy());
    if (String(request.url || "").startsWith(socketIoPrefix)) return;
    const pathname = toRequestPathname(request.url);
    if (pathname === SOCKET_IO_PATH) {
      refuseUpgrade(socket);
      return;
    }
    const declared = upgradePaths.some((path) => pathname === path || pathname.startsWith(`${path}/`));
    const before = upgradeSocketState(socket);
    setImmediate(() => {
      if (upgradeTaken(socket, before)) return;
      if (!declared) {
        refuseUpgrade(socket);
        return;
      }
      setTimeout(() => {
        if (!upgradeTaken(socket, before)) refuseUpgrade(socket);
      }, timeoutMs).unref();
    });
  };
  ownListeners.add(guardUpgrade);
  server.prependListener("upgrade", guardUpgrade);
  // An application listener whose paths nobody declared would lose every upgrade it takes only after a check: the
  // server fails to start instead, naming the setting.
  const requireDeclaredPaths = () => {
    const routes = server.listeners("upgrade").filter((listener) => !ownListeners.has(listener) && !isFastifyWebSocketListener(listener));
    if (routes.length > 0 && upgradePaths.length === 0) {
      throw new Error("The HTTP server has 'upgrade' listeners of the application's own, but no upgradePaths: list each " +
        "path they serve in config.realtime.upgradePaths (createSocketIoServer's upgradePaths), such as [\"/vnc\"], " +
        "or realtime refuses their upgrades that no listener took as the listeners ran.");
    }
  };
  if (server.listening) requireDeclaredPaths();
  else server.once("listening", requireDeclaredPaths);
}

/**
 * @fastify/websocket's listener, which hands every upgrade to Fastify's routes at once: Fastify answers each, a 404
 * included, so its paths need no declaring.
 * @param {Function} listener
 */
function isFastifyWebSocketListener(listener) {
  return listener.name === "onUpgrade" && String(listener).includes("fastify.routing(");
}

/**
 * The application's declared upgrade paths, each a path of its own ("/vnc"), without a trailing slash.
 * @param {unknown} paths
 * @returns {string[]}
 */
function declaredUpgradePaths(paths) {
  if (!Array.isArray(paths) || paths.some((path) => typeof path !== "string" || !/^\/[^?#\s]+$/u.test(path))) {
    throw new TypeError("upgradePaths lists paths starting with /, such as \"/vnc\", of the application's own upgrade listeners.");
  }
  return paths.map((path) => path.replace(/\/+$/u, ""));
}

/** @param {import("node:net").Socket} socket */
function upgradeSocketState(socket) {
  return {
    flowing: socket.readableFlowing,
    listeners: UPGRADE_SOCKET_EVENTS.map((event) => socket.listenerCount(event))
  };
}

/**
 * @param {import("node:net").Socket} socket
 * @param {ReturnType<typeof upgradeSocketState>} before The socket's state when the upgrade reached the listeners.
 */
function upgradeTaken(socket, before) {
  return socket.destroyed || !socket.writable || socket.bytesWritten > 0 || socket.readableFlowing !== before.flowing ||
    UPGRADE_SOCKET_EVENTS.some((event, index) => socket.listenerCount(event) > before.listeners[index]);
}

/** @param {import("node:net").Socket} socket */
function refuseUpgrade(socket) {
  socket.write(UNTAKEN_UPGRADE_ANSWER);
  socket.destroy();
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

// The tables realtime keeps outside table resources (its migration's `realtime_deliveries`, the queue that carries
// events between servers), for an app test's expectEveryTableOwned infrastructureTables.
const REALTIME_INFRASTRUCTURE_TABLES = Object.freeze(["realtime_deliveries"]);

export {
  REALTIME_INFRASTRUCTURE_TABLES,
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
