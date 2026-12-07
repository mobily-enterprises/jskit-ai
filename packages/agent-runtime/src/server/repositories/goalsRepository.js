import { AGENT_ROWS } from "../resources.js";
import { conversationKey, firstRow, rowOf } from "./rows.js";
import { earliest } from "../wakeLoop.js";

const OPEN = Object.freeze(["active", "paused"]);

/**
 * Every statement on goals (createGoals), on the agentGoals handle, in the owner's system context
 * (`options`). Each change answers nothing and leaves a goal that is gone as it is.
 * @param {object} dependencies
 * @param {import("@jskit-ai/resource-runtime/server/types").ResourceHandle} dependencies.goals
 * @param {Readonly<{ context: object }>} dependencies.options
 */
export function createGoalsRepository({ goals, options }) {
  const now = () => goals.raw("now()");
  const inSeconds = (seconds) => goals.raw("now() + make_interval(secs => ?)", [seconds]);
  const change = async (id, changes, more = {}) => {
    await goals.patch(id, changes, { ...options, missing: "skip", returning: "none", ...more });
  };
  const first = async (filters) => firstRow(AGENT_ROWS.goals, await goals.query({ filters, page: { size: 1 } }, options));

  /** The conversation's active or paused goal, or undefined. */
  function open(conversationId) {
    return first({ conversation_id: conversationKey(conversationId), statusIn: OPEN });
  }

  function active(conversationId) {
    return first({ conversation_id: conversationKey(conversationId), status: "active" });
  }

  async function create(attributes) {
    return rowOf(AGENT_ROWS.goals, await goals.create(attributes, options));
  }

  function editObjective(id, objective) {
    return change(id, { objective, updated_at: now() });
  }

  /** Paused, blocked (with its reason) or complete: no round queued. */
  function markStatus(id, status, reason) {
    return change(id, { status, ...(reason === undefined ? {} : { reason }), round_at: null, updated_at: now() });
  }

  /** Queues the next round now, unless one is queued already. */
  function queueRound(id) {
    return change(id, { round_at: now(), updated_at: now() }, { onlyIf: { round_at: null } });
  }

  /**
   * The paused goals of a conversation, or of each of a list of them, active again: one statement however many there
   * are. An empty list changes nothing.
   * @param {unknown | unknown[]} conversationIds
   */
  async function resumePaused(conversationIds) {
    const keys = [...new Set((Array.isArray(conversationIds) ? conversationIds : [conversationIds]).map((id) => String(conversationKey(id))))];
    if (keys.length < 1) {
      return;
    }
    await goals.patchWhere({ conversationIn: keys, status: "paused" }, { status: "active", updated_at: now() }, { ...options, onlyIf: { status: "paused" } });
  }

  /** The goal's row once it is leased to this server for a round, or null when no round is due. */
  function claimDue(leaseSeconds) {
    return goals.withTransaction(options, async (txOptions) => {
      const [due] = await goals.claim({ filters: { status: "active", roundDue: true }, sort: ["round_at"] }, txOptions);
      if (!due) {
        return null;
      }
      return rowOf(AGENT_ROWS.goals, await goals.patch(due.id, { lease_until: inSeconds(leaseSeconds) }, { ...txOptions, missing: "skip" }));
    });
  }

  /** Rounds stop: paused, with the reason of the error that stopped them when there is one. */
  function stopRounds(id, reason) {
    return change(id, { status: "paused", ...(reason === undefined ? {} : { reason }), lease_until: null, round_at: null });
  }

  /** The round waits: its lease let go, the round queued `seconds` from now. */
  function retryLater(id, seconds) {
    return change(id, { lease_until: null, round_at: inSeconds(seconds) });
  }

  function extendLease(id, seconds) {
    return change(id, { lease_until: inSeconds(seconds) });
  }

  /** Its server stopped the round part-way: due again now as the same round (`rounds` as before it), its lease let go. */
  function handOver(id, rounds) {
    return change(id, { lease_until: null, round_at: now(), rounds, updated_at: now() });
  }

  /**
   * The goal's row once its round has started (one more round), or undefined when it is gone. The round stays due under
   * its lease until it ends (finishRound, handOver, retryLater, stopRounds): a round whose server dies is due again once
   * that lease runs out, for any server, even when the server died before its reply saved a step.
   */
  async function startRound(id, rounds) {
    const current = await goals.patch(id, { rounds, updated_at: now() }, { ...options, missing: "skip" });
    return rowOf(AGENT_ROWS.goals, current ?? undefined);
  }

  /** The round ended: its lease let go, and no round queued until the next is (queueRound). */
  function finishRound(id) {
    return change(id, { lease_until: null, round_at: null, attempts: 0 });
  }

  /**
   * When the rounds' loop should look again: the first queued round's time (its lease let go or lapsed), or the first
   * live lease's end, whichever comes first; null when no active goal has either. One read of the active goals.
   */
  async function nextDue() {
    const at = new Date().toISOString();
    const [{ free = null, lapsed = null, leases = null } = {}] = await goals.aggregate({
      measures: {
        free: { min: "round_at", where: { lease_until: null } },
        lapsed: { min: "round_at", where: { lease_until: { lte: at } } },
        leases: { min: "lease_until", where: { lease_until: { gt: at } } }
      },
      filters: { status: "active" }
    }, options);
    return earliest(free, lapsed, leases);
  }

  return Object.freeze({
    open,
    active,
    create,
    editObjective,
    markStatus,
    queueRound,
    resumePaused,
    claimDue,
    stopRounds,
    retryLater,
    extendLease,
    handOver,
    startRound,
    finishRound,
    nextDue
  });
}
