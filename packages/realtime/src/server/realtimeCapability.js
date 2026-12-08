import {
  authenticationRequiredError,
  createAudienceContributors,
  createSocketRequest,
  realtimeAuthenticationRequired,
  registerSocketAudienceBootstrap,
  revalidateSocket
} from "./realtimeAudience.js";
import { createRealtimeDelivery, matchesLoginsEnded, matchesRealtimeEvent } from "./realtimeDelivery.js";
import { createDatabaseFanout } from "./realtimeFanout.js";
import { announceServedClientBuild } from "./servedClientBuild.js";
import {
  closeSocketIoRedisConnections,
  closeSocketIoServer,
  configureSocketIoRedisAdapter,
  countConnectedClients
} from "./runtime.js";

/** @typedef {import("@jskit-ai/auth-core/server/types").AuthService} AuthService */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeAppRoot} RuntimeAppRoot */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEvents} RuntimeEvents */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */

/**
 * The `runtime.realtime` capability over one Socket.IO server. It starts
 * delivering once every provider has booted, because the auth service may be
 * ready only then, and stops with the runtime.
 * @param {object} dependencies
 * @param {import("socket.io").Server} dependencies.io
 * @param {RuntimeLogger} dependencies.logger
 * @param {AuthService | null} dependencies.authService
 * @param {RuntimeEvents} dependencies.events
 * @param {RuntimeAppRoot | null} dependencies.appRoot
 * @param {import("./types.js").RealtimeAudienceScope | null} dependencies.audienceScope The contexts an
 *   audience's audienceUsers reads in; absent when no feature provides `realtime.audience-scope`.
 * @param {{ redisUrl: string, redisNamespace: string }} dependencies.redis
 * @param {import("@jskit-ai/database-runtime/server/types").RuntimeDatabase | null} dependencies.database The
 *   application's database, which carries events to the other servers sharing it when Redis is not configured; absent
 *   for a server without one.
 * @param {(ticket: string, purpose: "socket") => object | null} dependencies.takeTicket A handshake ticket's
 *   credentials, once; null for every ticket when nothing issues them.
 */
function createRealtimeCapability({ io, logger, authService, events, appRoot, audienceScope, redis, database, takeTicket }) {
  const audiences = createAudienceContributors();
  const connectionListeners = new Set();
  let authenticationRequired = false;
  /** @type {ReturnType<typeof createRealtimeDelivery> | null} */
  let delivery = null;
  /** @type {Awaited<ReturnType<typeof configureSocketIoRedisAdapter>> | null} */
  let redisConnection = null;
  /** @type {import("./types.js").DatabaseFanout | null} */
  let databaseFanout = null;

  function onConnection(listener) {
    // readable-check: allow method-probe - input validation: an application hands over its connection listener
    if (typeof listener !== "function") throw new TypeError("Realtime connection listener must be a function.");
    const releases = new Map();
    function attach(socket) {
      if (releases.has(socket)) return;
      let detach;
      async function readRequest() {
        const request = createSocketRequest(socket);
        const actor = await revalidateSocket({ socket, request, authService, audiences });
        if (!socket.connected || (!actor && realtimeAuthenticationRequired(authService))) {
          throw authenticationRequiredError();
        }
        if (actor) request.user = actor;
        return request;
      }
      function release() {
        socket.off("disconnect", release);
        releases.delete(socket);
        try { detach?.(); }
        catch (error) {
          logger.warn({ error: String(error?.message || error) }, "Realtime connection cleanup failed.");
        }
      }
      try {
        detach = listener({
          socket,
          // Hosts authorize this real connection request through their own
          // action boundary. Reading it alone does not grant local access.
          readRequest,
          async authenticate() {
            const request = await readRequest();
            if (!request.user) throw authenticationRequiredError();
            return request;
          }
        });
        // readable-check: allow method-probe - input validation: an application's listener returns its cleanup
        if (detach != null && typeof detach !== "function") {
          throw new TypeError("Realtime connection listeners must return a cleanup function or undefined.");
        }
        releases.set(socket, release);
        socket.on("disconnect", release);
      } catch (error) {
        logger.warn({ error: String(error?.message || error) }, "Realtime connection listener failed.");
      }
    }
    function stopListening() {
      io.off("connection", attach);
      for (const release of [...releases.values()]) release();
      connectionListeners.delete(stopListening);
    }
    connectionListeners.add(stopListening);
    io.on("connection", attach);
    for (const socket of io.sockets.sockets.values()) attach(socket);
    return stopListening;
  }

  /**
   * A package that knows which scopes (kind "user", "workspace" or
   * "workspace_user") an actor belongs to registers them during setup; sockets
   * join, and on revalidation leave, exactly the rooms its scopes name.
   * @param {import("./types.js").RealtimeAudienceContributor} contributor
   */
  function registerAudienceContributor(contributor) {
    audiences.register(contributor);
  }

  function diagnostics() {
    return Object.freeze({
      authenticationRequired,
      connectedClients: countConnectedClients(io),
      redisConfigured: redisConnection?.enabled === true,
      databaseFanout: databaseFanout !== null
    });
  }

  /**
   * Authenticates each socket and delivers every event that names a socket
   * event, to the other servers too: through Redis when it is configured, or
   * else through the application's database when it has one. Logins an auth
   * provider announces ended (`auth.logins-ended`) end their sockets on every
   * server the same way.
   */
  async function start() {
    delivery = createRealtimeDelivery({ io, logger, authService, audiences, audienceScope });
    authenticationRequired = realtimeAuthenticationRequired(authService);
    registerSocketAudienceBootstrap({ io, logger, authService, audiences, takeTicket });
    announceServedClientBuild({ io, appRoot, logger });
    redisConnection = await configureSocketIoRedisAdapter(io, { logger, ...redis });
    if (!redisConnection.enabled && database) {
      databaseFanout = createDatabaseFanout({ database, logger });
      try {
        await databaseFanout.start(delivery.receive);
      } catch (error) {
        databaseFanout = null;
        throw new Error(
          "Realtime delivers events to the other servers through the realtime_deliveries table, which it could not " +
            "read: run the application's migrations (npm run db:migrate).",
          { cause: error }
        );
      }
    }
    delivery.start({ redisConfigured: redisConnection.enabled, databaseFanout });
    events.register({
      id: "runtime.realtime.delivery",
      matches: matchesRealtimeEvent,
      handle: delivery.handle
    });
    events.register({
      id: "runtime.realtime.logins-ended",
      matches: matchesLoginsEnded,
      handle: delivery.endLogins
    });
  }

  /**
   * Closes Socket.IO's part of the HTTP server; the server's owner closes the server.
   */
  async function stop() {
    for (const release of [...connectionListeners]) release();
    if (delivery) delivery.stop();
    if (databaseFanout) await databaseFanout.stop();
    databaseFanout = null;
    await closeSocketIoServer(io);
    if (redisConnection) await closeSocketIoRedisConnections(redisConnection);
    authenticationRequired = false;
    redisConnection = null;
  }

  return Object.freeze({
    onConnection,
    registerAudienceContributor,
    diagnostics,
    start,
    stop
  });
}

export { createRealtimeCapability };
