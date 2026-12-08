// readable-check: allow no-transaction-reader - infrastructure: an ended login is announced when the transaction its write ran in ends, which only the transaction itself (options.trx, its executionPromise) tells
import { createAuthIdentityId } from "@jskit-ai/auth-core/server/authActor";

// Local auth's provider id, as its actors name it (auth-provider-local-core's authPayloads.js).
const LOCAL_PROVIDER_ID = "local";

// The runtime event @jskit-ai/realtime listens for: the logins of the provider identities `authIdentityIds` names (an
// actor's authIdentityId: "local:" and the account's id) ended, so their open sockets are checked again at once, on
// every server, instead of at realtime's next 30-second pass.
const LOGINS_ENDED_EVENT = "auth.logins-ended";

/** @typedef {{ ended(userId: string, options: { trx?: object | null }): void }} LoginEndings */

/** @type {LoginEndings} */
const NO_LOGIN_ENDINGS = Object.freeze({ ended() {} });

/**
 * Announces the accounts whose logins a write ended (a session revoked, the account disabled or deleted) as a
 * LOGINS_ENDED_EVENT, once the write is in the database every server reads: a write in a transaction when the
 * transaction ends, every account it ended in one announcement; a write on its own at once. An announcement made
 * before the commit would have the servers check the sockets against rows that still sign them in. Knex settles a
 * transaction alike whether it committed or rolled back, so a rolled-back write is announced too, and the servers
 * only find its logins still signed in.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeEvents | null} events Absent when the application has no
 *   runtime events, which leaves the sockets to realtime's 30-second pass.
 * @returns {LoginEndings}
 */
function createLoginEndings(events) {
  if (!events) return NO_LOGIN_ENDINGS;
  /** The accounts each open transaction ended so far, announced together when it commits. */
  const byTransaction = new WeakMap();

  function announce(userIds) {
    const authIdentityIds = [...userIds].map((userId) => createAuthIdentityId(LOCAL_PROVIDER_ID, userId));
    // Realtime logs its own failures; an announcement that fails leaves the sockets to the 30-second pass.
    Promise.try(() => events.publish({ type: LOGINS_ENDED_EVENT, authIdentityIds })).catch(() => {});
  }

  /**
   * The account's logins ended in a write with these call options.
   * @param {string} userId
   * @param {{ trx?: object | null }} options
   */
  function ended(userId, { trx = null } = {}) {
    const id = String(userId || "");
    if (!id) return;
    if (!trx) {
      announce([id]);
      return;
    }
    let userIds = byTransaction.get(trx);
    if (!userIds) {
      userIds = new Set();
      byTransaction.set(trx, userIds);
      // A Knex transaction's executionPromise settles when it commits or rolls back.
      const announceAll = () => announce(userIds);
      Promise.resolve(trx.executionPromise).then(announceAll, announceAll);
    }
    userIds.add(id);
  }

  return Object.freeze({ ended });
}

export { LOGINS_ENDED_EVENT, NO_LOGIN_ENDINGS, createLoginEndings };
