import { setTimeout as delay } from "node:timers/promises";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";

/**
 * How a running turn holds its conversation's lease: it beats every `heartbeatMs`, which also reads the Stop marks;
 * its lease runs out `leaseMs` after its last beat, so a stopped server's turn frees its conversation then; a turn
 * waiting for the lease, and a Stop waiting for a turn to end, look again every `pollMs`.
 */
const TURN_LEASE_TIMING = Object.freeze({ heartbeatMs: 1000, leaseMs: 15_000, pollMs: 250 });

// What a lease holds once no turn runs.
const FREE = Object.freeze({ holderToken: null, messageSid: null, turnRequestId: null, interruptToken: null, interruptJson: null });

/**
 * One turn at a time in each conversation, across every server on the database: a turn takes its conversation's
 * lease before it runs and gives it back when it ends; its server beats the lease while it runs, and a lease that
 * ran out (its server stopped) is taken over by the next turn or Stop, which fails the stopped server's turn. A Stop
 * on any server marks the lease (stopSeq), which the running turn reads at its next beat and the turns waiting read
 * before they take it; a message on a surface that interrupts marks the running turn alone (interruptToken).
 * @param {object} dependencies
 * @param {import("../types.js").TurnLeasesRepository} dependencies.repository
 * @param {() => number} [dependencies.now] The time in milliseconds since the epoch; servers' clocks must agree.
 * @param {{ heartbeatMs?: number, leaseMs?: number, pollMs?: number }} [dependencies.timing]
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} [dependencies.logger]
 */
function createTurnLeases({ repository, now = () => Date.now(), timing = {}, logger = silentLogger }) {
  const { heartbeatMs, leaseMs, pollMs } = { ...TURN_LEASE_TIMING, ...timing };
  for (const [name, value] of Object.entries({ heartbeatMs, leaseMs, pollMs })) {
    if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`The turn lease's ${name} must be a positive whole number.`);
  }

  /**
   * The Stops a turn entering the conversation has seen: a later Stop stops it, an earlier one does not.
   * @param {string} conversationId
   */
  async function enter(conversationId) {
    return (await repository.ensure(conversationId)).stopSeq;
  }

  /**
   * Waits for the conversation's lease and takes it for a turn that entered at `entered`. Answers `{ stop }`, the Stop
   * that stopped the turn while it waited, or `{ held, abandoned }`: the lease it holds (see hold) and, when it took
   * over a lease that ran out, the receipt id of the stopped server's turn. Calls `onWait` once if it has to wait;
   * `signal` ends the wait, throwing.
   * @param {string} conversationId
   * @param {{ token: string, messageSid: string, turnRequestId: string, entered: number, signal: AbortSignal,
   *   onWait: () => unknown, onStop: (stop: object) => void, onLost: () => void }} turn
   */
  async function acquire(conversationId, { token, messageSid, turnRequestId, entered, signal, onWait, onStop, onLost }) {
    let waited = false;
    for (;;) {
      signal.throwIfAborted();
      const lease = await repository.read(conversationId);
      if (lease.stopSeq > entered) return { stop: JSON.parse(lease.stopJson) };
      if (!lease.holderToken || lease.expiresAt <= now()) {
        const beat = lease.beat + 1;
        const taken = await repository.change(conversationId, { holderToken: lease.holderToken, beat: lease.beat, stopSeq: entered },
          { ...FREE, holderToken: token, messageSid, turnRequestId, expiresAt: now() + leaseMs, beat });
        if (taken) {
          return { held: hold(conversationId, { token, beat, entered, onStop, onLost }),
            abandoned: lease.holderToken ? lease.turnRequestId : null };
        }
        continue;
      }
      if (!waited) {
        waited = true;
        await onWait();
      }
      await delay(pollMs, undefined, { signal }).catch(() => {});
    }
  }

  /**
   * The lease a turn holds: beaten every heartbeatMs, which reads the Stop and interruption marks (`onStop` with
   * the mark) and notices a lease another server took over after it ran out (`onLost`). `release()` gives it back.
   */
  function hold(conversationId, { token, beat: taken, entered, onStop, onLost }) {
    let beat = taken;
    let ended = false;
    let beating = Promise.resolve();
    async function beatOnce() {
      if (ended) return;
      const kept = await repository.change(conversationId, { holderToken: token, beat }, { expiresAt: now() + leaseMs, beat: beat + 1 });
      if (!kept) {
        ended = true;
        clearInterval(timer);
        onLost();
        return;
      }
      beat += 1;
      const lease = await repository.read(conversationId);
      if (lease.stopSeq > entered) onStop(JSON.parse(lease.stopJson));
      else if (lease.interruptToken === token) onStop(JSON.parse(lease.interruptJson));
    }
    const timer = setInterval(() => {
      // A beat that fails (the database unreachable) is logged; the next tries again before the lease runs out.
      beating = beating.then(beatOnce).catch(error => logger.warn({ err: error, conversationId }, "An assistant turn's lease could not be renewed."));
    }, heartbeatMs);
    timer.unref();
    return Object.freeze({
      // A release that fails (the database unreachable) is logged, never failing the turn it ends: the lease then
      // runs out leaseMs after its last beat, and the conversation's next turn takes it over.
      async release() {
        clearInterval(timer);
        await beating;
        if (ended) return;
        ended = true;
        await repository.change(conversationId, { holderToken: token }, { ...FREE, beat: beat + 1 })
          .catch(error => logger.warn({ err: error, conversationId }, "An assistant turn's lease could not be released."));
      }
    });
  }

  /**
   * Marks a Stop on the conversation's lease: its running turn, on any server, and every turn waiting for it, stop.
   * Answers the token of the turn holding the lease then, or null when none was.
   * @param {string} conversationId
   * @param {object} stop conversationStop's, which the stopped turns record.
   */
  async function requestStop(conversationId, stop) {
    for (;;) {
      const lease = await repository.read(conversationId);
      if (!lease) return null;
      if (await repository.change(conversationId, { stopSeq: lease.stopSeq }, { stopSeq: lease.stopSeq + 1, stopJson: JSON.stringify(stop) })) {
        return lease.holderToken;
      }
    }
  }

  /**
   * Marks the conversation's running turn, if a live one runs, as stopped by a new message (`stop`).
   * @param {string} conversationId
   * @param {object} stop
   */
  async function interrupt(conversationId, stop) {
    const lease = await repository.read(conversationId);
    if (!lease?.holderToken || lease.expiresAt <= now()) return;
    await repository.change(conversationId, { holderToken: lease.holderToken }, { interruptToken: lease.holderToken, interruptJson: JSON.stringify(stop) });
  }

  /**
   * Waits until the turn `token` no longer holds the conversation's lease. A lease that runs out first is freed;
   * answers the receipt id of the turn it held then, which its stopped server never ended, or null.
   * @param {string} conversationId
   * @param {string} token
   */
  async function awaitRelease(conversationId, token) {
    for (;;) {
      const lease = await repository.read(conversationId);
      if (lease?.holderToken !== token) return null;
      if (lease.expiresAt <= now()) {
        if (await repository.change(conversationId, { holderToken: token, beat: lease.beat }, { ...FREE, beat: lease.beat + 1 })) {
          return lease.turnRequestId;
        }
        continue;
      }
      await delay(pollMs);
    }
  }

  return Object.freeze({
    enter,
    acquire,
    requestStop,
    interrupt,
    awaitRelease
  });
}

export { TURN_LEASE_TIMING, createTurnLeases };
