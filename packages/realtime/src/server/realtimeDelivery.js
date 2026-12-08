import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { rememberedAuthIdentityId, resolveAudienceTargets, revalidateSocket } from "./realtimeAudience.js";
import { countConnectedClients } from "./runtime.js";

/** @typedef {import("@jskit-ai/auth-core/server/types").AuthService} AuthService */
/** @typedef {import("./types.js").ActorRoomsResolver} ActorRoomsResolver */
/** @typedef {import("./types.js").ActorsRoomsResolver} ActorsRoomsResolver */
/** @typedef {import("./types.js").AudienceContributors} AudienceContributors */

const DELIVERY_EVENT = "jskit:realtime:delivery";
// The runtime event an auth provider publishes once logins have ended (signed out, revoked, or the account disabled or
// deleted) and committed: `authIdentityIds` names the provider identities (an actor's authIdentityId) whose sockets are
// checked again at once, on every server, instead of at the next 30-second pass.
const LOGINS_ENDED_EVENT = "auth.logins-ended";
// The rooms of the envelope that carries ended logins to the other servers: none, so a server from before
// @jskit-ai/realtime 0.2.95, which reads it as an event, delivers it to no socket.
const NO_TARGETS = Object.freeze({ broadcastAllClients: false, rooms: Object.freeze([]) });

function publicRealtimePayload(event) {
  const { realtime } = event;
  const canonical = {};
  for (const key of [
    "type", "source", "entity", "operation", "entityId", "scope", "actorId",
    "commandId", "sourceClientId", "occurredAt"
  ]) {
    if (Object.hasOwn(event, key)) canonical[key] = event[key];
  }
  const payload = realtime?.payload;
  if (payload != null && (typeof payload !== "object" || Array.isArray(payload))) {
    throw new TypeError("Realtime event payload must be an object when provided.");
  }
  return Object.freeze({
    ...(payload || {}),
    ...canonical
  });
}

/** One answer per question within one pass. */
function sharedWithinPass(load, keyOf) {
  const answers = new Map();
  return (value) => {
    const key = keyOf(value);
    if (!answers.has(key)) answers.set(key, (async () => load(value))());
    return answers.get(key);
  };
}

/**
 * The checks of one publish or 30-second pass. Identical socket requests share
 * one authentication (the auth service sees only the request), and sockets of
 * one actor share its contributed rooms. The rooms of the actors a pass names
 * up front are one bulk resolution, which the sockets it revalidates then
 * share, so no actor's rooms are looked up in full twice in a pass. Revalidation asks
 * only who is signed in, so the provider reads the app profile instead of
 * synchronizing it, and never refreshes a session the socket could not store.
 * @param {AuthService} authService
 * @param {ActorsRoomsResolver} resolveActorsRooms
 */
function createPassChecks(authService, resolveActorsRooms) {
  const roomLookups = new Map();

  /** @param {Iterable<string>} actorIds Resolved together, except those this pass already has. */
  function lookUpActorsRooms(actorIds) {
    const unknown = [...new Set(actorIds)].filter((actorId) => !roomLookups.has(actorId));
    if (unknown.length === 0) return;
    const lookup = (async () => resolveActorsRooms(unknown))();
    // A failed lookup fails each revalidation that waits for it, not the process.
    lookup.catch(() => {});
    for (const actorId of unknown) roomLookups.set(actorId, lookup);
  }

  /** @type {ActorRoomsResolver} */
  async function resolveActorRooms(actorId) {
    lookUpActorsRooms([actorId]);
    return (await roomLookups.get(actorId)).get(actorId);
  }

  return Object.freeze({
    authenticateRequest: sharedWithinPass(
      (request) => authService.authenticateRequest(request, { syncProfile: false, refreshSession: false }),
      JSON.stringify
    ),
    lookUpActorsRooms,
    audiences: Object.freeze({ resolveActorRooms })
  });
}

/**
 * The actor a socket signed in as, when it did.
 * @param {import("socket.io").Socket} socket
 */
function rememberedActorId(socket) {
  return socket.data.actorId || null;
}

/**
 * @param {object} dependencies
 * @param {import("socket.io").Server} dependencies.io
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 * @param {AuthService | null} dependencies.authService Absent when no auth.service is installed.
 * @param {AudienceContributors} dependencies.audiences The rooms revalidation may make a socket join.
 *   With no contributors registered, a socket stays in the rooms it already has.
 * @param {import("./types.js").RealtimeAudienceScope | null} dependencies.audienceScope The contexts an
 *   audience's audienceUsers reads in; absent when no feature provides `realtime.audience-scope`.
 */
function createRealtimeDelivery({ io, logger, authService, audiences: { mayContribute, resolveActorsRooms }, audienceScope }) {
  // With an auth.service, each socket is revalidated before it receives an event, except one the service holds until
  // its login ends (realtime.holdSocket), which keeps the actor its handshake or the 30-second pass authenticated;
  // without one, events go straight to their rooms.
  const guarded = Boolean(authService);
  const authorizeEvent = authService?.realtime?.authorizeEvent ?? null;
  // readable-check: allow method-probe - input validation: an auth provider's realtime policy may name authorizeEvent()
  if (authorizeEvent !== null && typeof authorizeEvent !== "function") {
    throw new TypeError("Realtime authorizeEvent must be a function.");
  }
  let redisEnabled = false;
  /** @type {import("./types.js").DatabaseFanout | null} */
  let fanout = null;
  let revalidationTimer = null;
  let stopped = false;

  /**
   * @param {import("socket.io").Socket} socket
   * @param {ReturnType<typeof createPassChecks>} checks
   * @param {{ reuseHeld?: boolean }} [options] A delivery reuses the actor of a socket its auth service holds until
   *   its login ends; the 30-second pass authenticates every socket.
   */
  async function revalidate(socket, checks, { reuseHeld = false } = {}) {
    try {
      return await revalidateSocket({
        socket,
        authService,
        audiences: checks.audiences,
        authenticateRequest: checks.authenticateRequest,
        reuseHeld
      });
    } catch (error) {
      socket.disconnect(true);
      logger.warn({ error: String(error?.message || error) }, "Realtime socket revalidation failed.");
      return null;
    }
  }

  /**
   * The sockets that can receive the event, and so are revalidated before it.
   * A socket outside every target room can enter one only by revalidation
   * joining a contributed room, and the rooms it joins are exactly its actor's
   * (a socket whose login now names another actor is disconnected instead). So
   * a socket outside is checked only when its actor is contributed into a
   * target room, or when it has no actor yet and may sign in now. One bulk
   * question asks the contributors about the outside actors and the target
   * rooms only, so a publish to one workspace reads that workspace's
   * memberships among them, not every online actor's, and a publish to user
   * rooms reads none when no contributor names user rooms. The inside sockets'
   * actors are looked up in full meanwhile, for their revalidation. Any other
   * socket is left to the 30-second pass.
   * @param {{ broadcastAllClients: boolean, rooms: readonly string[] }} targets
   * @param {ReturnType<typeof createPassChecks>} checks
   */
  async function candidateSockets(targets, checks) {
    const sockets = [...io.sockets.sockets.values()];
    if (targets.broadcastAllClients) return sockets;
    const inTargets = (socket) => targets.rooms.some((room) => socket.rooms.has(room));
    const contributable = targets.rooms.filter((room) => mayContribute(room));
    if (contributable.length === 0) return sockets.filter(inTargets);

    const inside = sockets.filter(inTargets);
    checks.lookUpActorsRooms(inside.map(rememberedActorId).filter(Boolean));
    const outsideActorIds = new Set(sockets.filter((socket) => !inTargets(socket)).map(rememberedActorId).filter(Boolean));
    let enteringRooms = null;
    try {
      enteringRooms = await resolveActorsRooms([...outsideActorIds], { rooms: contributable });
    } catch {
      // Every outside socket is revalidated instead, which meets a failing lookup and disconnects it, as before.
    }
    return sockets.filter((socket) => {
      if (inTargets(socket)) return true;
      const actorId = rememberedActorId(socket);
      return !actorId || enteringRooms === null || enteringRooms.get(actorId).size > 0;
    });
  }

  async function deliverLocal({ eventName, payload, targets }) {
    const checks = createPassChecks(authService, resolveActorsRooms);
    const candidates = await candidateSockets(targets, checks);
    checks.lookUpActorsRooms(candidates.map(rememberedActorId).filter(Boolean));
    await Promise.all(candidates.map(async (socket) => {
      try {
        const actor = await revalidate(socket, checks, { reuseHeld: true });
        if (!socket.connected) return;
        if (!targets.broadcastAllClients && !targets.rooms.some((room) => socket.rooms.has(room))) return;
        if (authorizeEvent) {
          const authorized = await authService.realtime.authorizeEvent({
            actor,
            event: { name: eventName, payload }
          });
          if (authorized !== true) return;
        }
        if (socket.connected) socket.emit(eventName, payload);
      } catch (error) {
        logger.warn({ socketEvent: eventName, error: String(error?.message || error) }, "Realtime delivery denied after authorization failure.");
      }
    }));
  }

  /**
   * Checks again, now, this server's sockets that last authenticated as one of the identities: a login that ended is
   * disconnected, and any other socket of the identity (a session that is still signed in) stays.
   * @param {readonly string[]} authIdentityIds
   */
  async function revalidateLogins(authIdentityIds) {
    const ended = new Set(authIdentityIds);
    const sockets = [...io.sockets.sockets.values()].filter((socket) => ended.has(rememberedAuthIdentityId(socket)));
    if (sockets.length === 0) return;
    const checks = createPassChecks(authService, resolveActorsRooms);
    checks.lookUpActorsRooms(sockets.map(rememberedActorId).filter(Boolean));
    await Promise.all(sockets.map((socket) => revalidate(socket, checks)));
  }

  /** Delivers to this server's sockets: each checked, when an auth service guards them, or straight to the rooms. */
  async function deliverHere(envelope) {
    if (envelope.loginsEnded) {
      if (guarded) await revalidateLogins(envelope.loginsEnded);
      return;
    }
    const { eventName, payload, targets } = envelope;
    if (guarded) {
      await deliverLocal(envelope);
    } else if (targets.broadcastAllClients) {
      io.emit(eventName, payload);
    } else if (targets.rooms.length) {
      io.to(targets.rooms).emit(eventName, payload);
    }
  }

  /**
   * An event another server published, delivered to this server's sockets.
   * @param {import("./types.js").DeliveryEnvelope} envelope
   */
  async function receive(envelope) {
    try {
      await deliverHere(envelope);
    } catch (error) {
      logger.warn({ error: String(error?.message || error) }, "Realtime peer delivery failed.");
    }
  }

  /** Hands the event to the other servers: through Redis, or through the shared database. */
  async function publishToPeers(envelope) {
    try {
      if (guarded && redisEnabled) io.serverSideEmit(DELIVERY_EVENT, envelope);
      if (fanout) await fanout.publish(envelope);
    } catch (error) {
      logger.warn({ socketEvent: envelope.eventName, error: String(error?.message || error) }, "Realtime peer publication failed.");
    }
  }

  function scheduleRevalidation() {
    if (stopped) return;
    revalidationTimer = setTimeout(async () => {
      const checks = createPassChecks(authService, resolveActorsRooms);
      const sockets = [...io.sockets.sockets.values()];
      checks.lookUpActorsRooms(sockets.map(rememberedActorId).filter(Boolean));
      await Promise.all(sockets.map((socket) => revalidate(socket, checks)));
      scheduleRevalidation();
    }, 30_000);
    revalidationTimer.unref();
  }

  /**
   * @param {object} [peers] How events reach the other servers, when any do.
   * @param {boolean} [peers.redisConfigured] Socket.IO's Redis adapter carries them.
   * @param {import("./types.js").DatabaseFanout | null} [peers.databaseFanout] The
   *   shared database carries them, for a deployment without Redis.
   */
  function start({ redisConfigured = false, databaseFanout = null } = {}) {
    redisEnabled = redisConfigured;
    fanout = databaseFanout;
    if (guarded) {
      io.on(DELIVERY_EVENT, receive);
      scheduleRevalidation();
    }
  }

  function stop() {
    stopped = true;
    clearTimeout(revalidationTimer);
    if (guarded) io.off(DELIVERY_EVENT, receive);
  }

  /**
   * Logins an auth provider announced ended (see matchesLoginsEnded): their sockets on this server and every other
   * are checked again now; once stopped, nothing is. The 30-second pass still catches a login whose end nobody
   * announced.
   * @param {{ authIdentityIds?: unknown }} event
   */
  async function endLogins(event) {
    if (!guarded || stopped) return;
    try {
      const listed = Array.isArray(event.authIdentityIds) ? event.authIdentityIds : [];
      const loginsEnded = [...new Set(listed.map((value) => normalizeText(value)).filter(Boolean))];
      if (loginsEnded.length === 0) return;
      const envelope = { eventName: "", payload: {}, targets: NO_TARGETS, loginsEnded };
      await Promise.all([publishToPeers(envelope), deliverHere(envelope)]);
    } catch (error) {
      logger.warn({ error: String(error?.message || error) }, "Realtime could not end the sockets of ended logins; the 30-second pass does.");
    }
  }

  /** @param {object} event A published runtime event whose realtime part names a socket event (see matchesRealtimeEvent). */
  async function handle(event) {
    // A stopped server's sockets are closing, and its database may be.
    if (stopped) return;
    try {
      const eventName = normalizeText(event.realtime.event);
      const targets = await resolveAudienceTargets(event.realtime.audience, event, { logger, audienceScope });
      const payload = publicRealtimePayload(event);
      const envelope = { eventName, payload, targets };
      await Promise.all([publishToPeers(envelope), deliverHere(envelope)]);
      logger.debug({
        socketEvent: eventName,
        rooms: targets.rooms,
        broadcastAllClients: targets.broadcastAllClients,
        connectedClients: countConnectedClients(io)
      }, "Realtime delivered an action event.");
    } catch (error) {
      logger.warn({ socketEvent: event.realtime?.event, error: String(error?.message || error) }, "Realtime delivery failed; the domain mutation remains successful.");
    }
  }

  return Object.freeze({
    start,
    stop,
    handle,
    endLogins,
    receive
  });
}

/**
 * Whether a published runtime event names a socket event for realtime to deliver.
 * @param {object} event
 */
function matchesRealtimeEvent(event) {
  return Boolean(normalizeText(event.realtime?.event));
}

/**
 * Whether a published runtime event announces ended logins for realtime to end their sockets.
 * @param {object} event
 */
function matchesLoginsEnded(event) {
  return event.type === LOGINS_ENDED_EVENT;
}

export { LOGINS_ENDED_EVENT, createRealtimeDelivery, matchesLoginsEnded, matchesRealtimeEvent };
