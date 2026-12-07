import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { failure, stateErrorFields } from "./conversationRefusals.js";

/** @typedef {import("./conversationEntries.js").ConversationEntry} ConversationEntry */

/**
 * How a running turn holds its conversation's lease: its server beats it every `heartbeatMs`, which also reads the
 * Stop marks and the steers queued for it; the lease runs out `leaseMs` after its last beat, so a stopped server's
 * turn frees its conversation then; a Stop or a steer waiting on another server looks again every `pollMs`.
 */
const CONVERSATION_TURN_LEASE_TIMING = Object.freeze({ heartbeatMs: 1000, leaseMs: 15_000, pollMs: 250 });

/** The storage methods that keep each conversation's turn lease where every server reads it. */
const TURN_LEASE_METHODS = Object.freeze(["readTurnLease", "writeTurnLease"]);

// The steers a lease keeps: the waiting ones, and the newest settled ones, whose senders read their outcome.
const KEPT_STEERS = 20;

/** A conversation's lease while no turn ever held it. */
const FREE_LEASE = Object.freeze({ holder: null, expiresAt: 0, authorId: null, turnId: null, messageIds: Object.freeze([]), stopSeq: 0,
  stop: null, steers: Object.freeze([]) });

/** The lease a turn holds when its conversation is the host's, whose own admission keeps one turn at a time. */
const NO_TURN_LEASE = Object.freeze({ token: null, settleSteer() {}, async release() {} });

/** The refusal a steer gets when no turn runs for it to reach. */
const noTurnToSteer = () => Object.assign(failure("There is no active native turn to steer. Send a new message.", "conversation_steer_turn_finished", 409,
  { messageCode: "assistant.conversation.noActiveTurnToSteer" }), { delivery: "not-sent" });

/** The refusal of a steer whose server stopped after it took the steer, before it said whether it delivered it. */
const steerUncertain = () => failure("The server running this answer stopped before it confirmed this instruction.", "conversation_delivery_uncertain", 409,
  { messageCode: "assistant.conversation.steerUnconfirmed" });

/**
 * The storage methods a conversation storage lacks to keep turn leases every server shares.
 * @param {import("../types.js").ConversationStorage | undefined} storage
 */
function missingTurnLeaseMethods(storage) {
  // readable-check: allow method-probe - optional operation: a storage shared by several servers keeps their turn leases; one process's need not
  return Object.freeze(TURN_LEASE_METHODS.filter(name => typeof storage?.[name] !== "function"));
}

/**
 * Turn leases kept in this process: one store per storage object (`processLeases`), so the runtimes of one process
 * that share a storage share its leases, as far as that storage is shared.
 */
function createProcessTurnLeaseStore() {
  // per-process: the leases of a storage that keeps none of its own, which only this process's runtimes share
  const leases = new Map();
  async function readTurnLease(scope) {
    return structuredClone(leases.get(scope) ?? null);
  }
  async function writeTurnLease(scope, version, lease) {
    if ((leases.get(scope)?.version ?? 0) !== version) return false;
    leases.set(scope, { version: version + 1, lease: structuredClone(lease) });
    return true;
  }
  return Object.freeze({
    readTurnLease,
    writeTurnLease
  });
}

// readable-check: allow no-process-state - per-process: the leases of each storage object that keeps none, keyed by that object
const processLeases = new WeakMap();

/**
 * Where a runtime keeps its turn leases: the storage's own (`readTurnLease` and `writeTurnLease`), or, for a storage
 * without them, this process's leases of that storage object.
 * @param {import("../types.js").ConversationStorage | undefined} storage
 */
function conversationTurnLeaseStore(storage) {
  if (!storage) return createProcessTurnLeaseStore();
  if (!missingTurnLeaseMethods(storage).length) {
    return Object.freeze({
      readTurnLease: scope => storage.readTurnLease(scope),
      writeTurnLease: (scope, version, lease) => storage.writeTurnLease(scope, version, lease)
    });
  }
  if (!processLeases.has(storage)) processLeases.set(storage, createProcessTurnLeaseStore());
  return processLeases.get(storage);
}

/** A refusal as a lease keeps it for the server that waits on it. */
function savedRefusal(error) {
  return { message: String(error?.message || "The instruction was not delivered."), code: String(error?.code || "conversation_delivery_uncertain"),
    status: Number(error?.status) || 409, ...(error?.messageCode ? { messageCode: error.messageCode, messageParams: error.messageParams || {} } : {}),
    ...(error?.delivery ? { delivery: error.delivery } : {}) };
}

/** The refusal a lease kept, as the server that waits on it throws it. */
function keptRefusal(saved) {
  const error = failure(saved.message, saved.code, saved.status, saved.messageCode ? { messageCode: saved.messageCode, messageParams: saved.messageParams } : {});
  return saved.delivery ? Object.assign(error, { delivery: saved.delivery }) : error;
}

/**
 * The steers a lease keeps once its turn no longer runs: the waiting ones refused (a queued one was never sent, a
 * taken one may have been), and the newest settled ones.
 * @param {object[]} steers
 * @param {boolean} [keepTaken] Whether the steers this server took stay taken, for it to settle.
 */
function endedSteers(steers, keepTaken = false) {
  return steers.map(steer => steer.state === "queued" ? { ...steer, state: "refused", error: savedRefusal(noTurnToSteer()) }
    : steer.state === "taken" && !keepTaken ? { ...steer, state: "refused", error: savedRefusal(steerUncertain()) } : steer).slice(-KEPT_STEERS);
}

/**
 * One turn at a time in each conversation across every server that shares its storage: a turn takes its
 * conversation's lease before it starts and gives it back when it ends; its server beats the lease while it runs, and
 * a lease that ran out (its server stopped) is taken over by the next message or Stop, which fails the stopped
 * server's turn. A Stop on any server marks the lease (stopSeq), and a steer on any server is queued on it; the
 * running turn reads both at its next beat. A server's subscribers hear another server's turn through the lease too.
 * @param {object} dependencies
 * @param {{ readTurnLease: (scope: string) => Promise<{ version: number, lease: object } | null>,
 *   writeTurnLease: (scope: string, version: number, lease: object) => Promise<boolean> }} dependencies.store
 * @param {{ heartbeatMs: number, leaseMs: number, pollMs: number }} dependencies.timing
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 * @param {() => number} [dependencies.now] The time in milliseconds since the epoch; servers' clocks must agree.
 */
function createConversationTurnLeases({ store, timing, logger, now = Date.now }) {
  const { heartbeatMs, leaseMs, pollMs } = timing;
  // per-process: the tokens of the turns this runtime runs, so its own turn is never heard as another server's
  const tokens = new Set();

  /** @param {object} lease */
  const live = lease => Boolean(lease.holder) && lease.expiresAt > now();

  /** @param {string} scope */
  async function read(scope) {
    const saved = await store.readTurnLease(scope);
    return { version: saved?.version ?? 0, lease: { ...FREE_LEASE, ...saved?.lease } };
  }

  /**
   * Writes `change(lease)` over the lease it was given, again until no other server wrote in between; a change that
   * answers null writes nothing.
   * @param {string} scope
   * @param {(lease: object) => object | null} change
   */
  async function update(scope, change) {
    for (;;) {
      const { version, lease } = await read(scope);
      const next = change(lease);
      if (!next) return { previous: lease, lease, written: false };
      if (await store.writeTurnLease(scope, version, next)) return { previous: lease, lease: next, written: true };
    }
  }

  /**
   * Takes the conversation's lease for a turn about to start, or answers `{ busy }` while another live turn holds it.
   * `abandoned` says it took over a lease whose server stopped renewing it, whose turn the caller then fails.
   * @param {string} scope
   * @param {{ messageId: string, authorId: string | null, current: (held: object) => { turnId: string | null, messageIds: string[] },
   *   onStop: (stop: object, held: object) => void, onSteer: (steer: object, held: object) => void, onLost: (held: object) => void }} turn
   */
  async function claim(scope, { messageId, authorId, current, onStop, onSteer, onLost }) {
    const token = randomUUID();
    const { previous, written } = await update(scope, lease => live(lease) ? null
      : { ...lease, holder: token, expiresAt: now() + leaseMs, authorId, turnId: null, messageIds: [messageId], steers: endedSteers(lease.steers) });
    if (!written) return { busy: true };
    tokens.add(token);
    return { held: hold(scope, { token, entered: previous.stopSeq, current, onStop, onSteer, onLost }), abandoned: Boolean(previous.holder) };
  }

  /** The lease a turn holds: beaten every heartbeatMs until `release()`. */
  function hold(scope, { token, entered, current, onStop, onSteer, onLost }) {
    let ended = false;
    let stopped = false;
    let beating = Promise.resolve();
    async function beatOnce() {
      if (ended) return;
      let taken = [];
      const { lease, written } = await update(scope, lease => {
        if (lease.holder !== token) return null;
        taken = lease.steers.filter(steer => steer.state === "queued");
        const { turnId, messageIds } = current(held);
        return { ...lease, expiresAt: now() + leaseMs, turnId, messageIds,
          steers: lease.steers.map(steer => steer.state === "queued" ? { ...steer, state: "taken" } : steer) };
      });
      if (!written) {
        ended = true;
        clearInterval(timer);
        tokens.delete(token);
        onLost(held);
        return;
      }
      if (lease.stopSeq > entered && !stopped) {
        stopped = true;
        onStop(lease.stop, held);
      }
      for (const steer of taken) onSteer(steer, held);
    }
    const timer = setInterval(() => {
      // A beat that fails (the storage unreachable) is logged; the next tries again before the lease runs out.
      beating = beating.then(beatOnce).catch(error => logger.warn({ error, conversationId: scope }, "A conversation turn's lease could not be renewed."));
    }, heartbeatMs);
    timer.unref();
    const held = Object.freeze({
      token,
      /**
       * Saves what became of a steer this turn took, for the server that queued it.
       * @param {string} messageId
       * @param {{ receipt: object } | { error: unknown }} outcome
       */
      settleSteer(messageId, outcome) {
        update(scope, lease => {
          const index = lease.steers.findIndex(steer => steer.messageId === messageId && steer.state === "taken");
          if (index < 0) return null;
          const settled = "receipt" in outcome ? { state: "admitted", receipt: outcome.receipt } : { state: "refused", error: savedRefusal(outcome.error) };
          return { ...lease, steers: lease.steers.with(index, { ...lease.steers[index], ...settled }) };
        }).catch(error => logger.warn({ error, conversationId: scope, messageId }, "A steer's outcome could not be saved; its sender's wait ends with the lease."));
      },
      // A release that fails (the storage unreachable) is logged, never failing the turn it ends: the lease then runs out
      // leaseMs after its last beat, and the conversation's next turn takes it over.
      async release() {
        clearInterval(timer);
        await beating;
        tokens.delete(token);
        if (ended) return;
        ended = true;
        await update(scope, lease => lease.holder !== token ? null
          : { ...lease, holder: null, expiresAt: 0, steers: endedSteers(lease.steers, true) })
          .catch(error => logger.warn({ error, conversationId: scope }, "A conversation turn's lease could not be released."));
      }
    });
    return held;
  }

  /**
   * The lease of a turn another server runs, or null when none runs. A turn this runtime runs is its own.
   * @param {string} scope
   */
  async function runningElsewhere(scope) {
    const { lease } = await read(scope);
    return live(lease) && !tokens.has(lease.holder) ? lease : null;
  }

  /**
   * Marks a Stop on the lease of a turn another server runs, and waits for that turn to end. A lease that runs out
   * first is freed, and answers `abandoned`: its server stopped, and the caller fails its turn.
   * @param {string} scope
   * @param {object} stop conversationStop's, which the stopped turn records.
   */
  async function stopElsewhere(scope, stop) {
    const { previous, written } = await update(scope, lease => lease.holder && !tokens.has(lease.holder)
      ? { ...lease, stopSeq: lease.stopSeq + 1, stop } : null);
    if (!written) return { stopped: false, abandoned: false };
    const token = previous.holder;
    for (;;) {
      const { version, lease } = await read(scope);
      if (lease.holder !== token) return { stopped: true, abandoned: false };
      if (lease.expiresAt <= now()) {
        if (await store.writeTurnLease(scope, version, { ...lease, holder: null, expiresAt: 0, steers: endedSteers(lease.steers) })) {
          return { stopped: true, abandoned: true };
        }
        continue;
      }
      await delay(pollMs);
    }
  }

  /**
   * Whether a turn another server runs is answering `messageId`.
   * @param {string} scope
   * @param {string} messageId
   */
  async function answersElsewhere(scope, messageId) {
    return Boolean((await runningElsewhere(scope))?.messageIds.includes(messageId));
  }

  /**
   * Queues a steer for the turn another server runs, and waits for that server to deliver it: answers its receipt,
   * or throws its refusal.
   * @param {string} scope
   * @param {{ messageId: string, text: string, origin: string, attachmentIds?: string[], data?: object }} steer
   */
  async function steer(scope, steer) {
    let existing = null;
    const { written } = await update(scope, lease => {
      existing = lease.steers.find(saved => saved.messageId === steer.messageId) || null;
      if (existing || !live(lease) || tokens.has(lease.holder)) return null;
      return { ...lease, steers: [...lease.steers.filter(saved => !["admitted", "refused"].includes(saved.state)),
        ...lease.steers.filter(saved => ["admitted", "refused"].includes(saved.state)).slice(-KEPT_STEERS), { ...steer, state: "queued" }] };
    });
    if (!written && !existing) throw noTurnToSteer();
    for (;;) {
      const { lease } = await read(scope);
      const saved = lease.steers.find(entry => entry.messageId === steer.messageId);
      if (!saved) throw noTurnToSteer();
      if (saved.state === "admitted") return saved.receipt;
      if (saved.state === "refused") throw keptRefusal(saved.error);
      if (!live(lease)) throw saved.state === "queued" ? noTurnToSteer() : steerUncertain();
      await delay(pollMs);
    }
  }

  /**
   * Whether a turn of this runtime holds the lease under `token`.
   * @param {string | null} token
   */
  function holdsHere(token) {
    return tokens.has(token);
  }

  return Object.freeze({
    read,
    claim,
    runningElsewhere,
    stopElsewhere,
    answersElsewhere,
    steer,
    holdsHere,
    live
  });
}

/**
 * What a server's subscribers hear of a turn another server runs: its start (phase `working`), each message it admits
 * (`accepted`) and its end (`settled`, as the saved turn says), read from the conversation's lease every heartbeat
 * while the conversation has subscribers here. Each tells a subscriber to read the saved conversation again; the
 * text a reply streams as it is written reaches only the subscribers of the server running the turn.
 * @param {object} dependencies
 * @param {ReturnType<typeof createConversationTurnLeases>} dependencies.leases
 * @param {import("./conversationEvents.js").ConversationEvents} dependencies.events
 * @param {import("../types.js").ReentrantConversationStorage | null} dependencies.storage
 * @param {number} dependencies.heartbeatMs
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 */
function createConversationTurnRelay({ leases, events, storage, heartbeatMs, logger }) {
  /** @type {WeakMap<ConversationEntry, { followers: number, timer: ReturnType<typeof setInterval>, heard: object, polling: Promise<void> }>} */
  const followed = new WeakMap();

  /** @param {ConversationEntry} entry */
  async function poll(entry, state) {
    const { lease } = await leases.read(entry.id);
    const remote = leases.live(lease) && !leases.holdsHere(lease.holder) ? lease : null;
    const heard = state.heard;
    if (remote) {
      if (heard.holder !== remote.holder) await events.setPhase(entry, "working", remote.turnId || undefined);
      const announced = heard.holder === remote.holder ? heard.messageIds : [];
      if (remote.turnId) for (const messageId of remote.messageIds) {
        if (!announced.includes(messageId)) await events.emit(entry, { type: "accepted", status: "accepted", messageId, turnId: remote.turnId });
      }
      state.heard = { holder: remote.holder, turnId: remote.turnId, messageIds: remote.turnId ? remote.messageIds : [] };
      return;
    }
    if (!heard.holder) return;
    state.heard = { holder: null, turnId: null, messageIds: [] };
    if (leases.holdsHere(lease.holder) || entry.active) return;
    await events.setPhase(entry, "", heard.turnId || undefined);
    if (!heard.turnId) return;
    const saved = (await storage.read(entry.id, transaction => transaction.readTurn(heard.turnId)))?.metadata?.runtime;
    const error = saved?.error || "";
    await events.emit(entry, { type: "settled", turnId: heard.turnId, status: saved?.status || "interrupted", error, ...stateErrorFields(error, saved?.stopped) });
  }

  /**
   * Follows the turns other servers run in a stored conversation while a subscriber here listens; answers the release.
   * @param {ConversationEntry} entry
   */
  function follow(entry) {
    let state = followed.get(entry);
    if (!state) {
      state = { followers: 0, heard: { holder: null, turnId: null, messageIds: [] }, polling: Promise.resolve(), timer: setInterval(() => {
        if (entry.disposed) {
          clearInterval(state.timer);
          followed.delete(entry);
          return;
        }
        // A failed read is logged; the next beat reads the lease again.
        state.polling = state.polling.then(() => poll(entry, state))
          .catch(error => logger.warn({ error, conversationId: entry.id }, "Another server's turn could not be followed."));
      }, heartbeatMs) };
      state.timer.unref();
      followed.set(entry, state);
    }
    state.followers += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      state.followers -= 1;
      if (state.followers > 0 || followed.get(entry) !== state) return;
      clearInterval(state.timer);
      followed.delete(entry);
    };
  }

  return Object.freeze({
    follow
  });
}

/** @typedef {ReturnType<typeof createConversationTurnLeases>} ConversationTurnLeases */
/** @typedef {ReturnType<typeof createConversationTurnRelay>} ConversationTurnRelay */

export { CONVERSATION_TURN_LEASE_TIMING, NO_TURN_LEASE, conversationTurnLeaseStore, createConversationTurnLeases, createConversationTurnRelay,
  missingTurnLeaseMethods, noTurnToSteer };
