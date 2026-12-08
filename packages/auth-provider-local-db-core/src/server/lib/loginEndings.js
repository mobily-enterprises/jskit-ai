// readable-check: allow no-transaction-reader - infrastructure: an ended login is announced when the transaction its write ran in ends, which only the transaction itself (options.trx, its executionPromise) tells
import { createAuthIdentityId } from "@jskit-ai/auth-core/server/authActor";

// Local auth's provider id, as its actors name it (auth-provider-local-core's authPayloads.js).
const LOCAL_PROVIDER_ID = "local";

// The runtime event @jskit-ai/realtime listens for: the logins of the provider identities `authIdentityIds` names (an
// actor's authIdentityId: "local:" and the account's id) ended, so their open sockets are checked again at once, on
// every server, instead of at realtime's next 30-second pass.
const LOGINS_ENDED_EVENT = "auth.logins-ended";

// How long a stopping server waits for the announcements still being published before it closes the database anyway.
const LOGIN_ENDINGS_SHUTDOWN_WAIT_MS = 10_000;

/**
 * @typedef {{
 *   ended(userId: string, options: { trx?: object | null }): void,
 *   settled(options?: { timeoutMs?: number }): Promise<boolean>
 * }} LoginEndings
 */

/** @type {LoginEndings} */
const NO_LOGIN_ENDINGS = Object.freeze({ ended() {}, settled: async () => true });

/**
 * Announces the accounts whose logins a write ended (a session revoked, the account disabled or deleted) as a
 * LOGINS_ENDED_EVENT, once the write is in the database every server reads: a write in a transaction when the
 * transaction ends, every account it ended in one announcement; a write on its own at once. An announcement made
 * before the commit would have the servers check the sockets against rows that still sign them in. Knex settles a
 * transaction alike whether it committed or rolled back, so a rolled-back write is announced too, and the servers
 * only find its logins still signed in. A stopping server waits for the announcements still being published (settled)
 * before it closes the database, which their delivery writes to.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeEvents | null} events Absent when the application has no
 *   runtime events, which leaves the sockets to realtime's 30-second pass.
 * @returns {LoginEndings}
 */
function createLoginEndings(events) {
  if (!events) return NO_LOGIN_ENDINGS;
  /** The accounts each open transaction ended so far, announced together when it commits. */
  const byTransaction = new WeakMap();
  /** The announcements started and not yet settled, a transaction's from its first ended login on. */
  const announcing = new Set();

  /** @param {Promise<unknown>} work */
  function track(work) {
    // Realtime logs its own failures; an announcement that fails leaves the sockets to the 30-second pass.
    const announcement = work.catch(() => {}).finally(() => {
      announcing.delete(announcement);
    });
    announcing.add(announcement);
  }

  function announce(userIds) {
    const authIdentityIds = [...userIds].map((userId) => createAuthIdentityId(LOCAL_PROVIDER_ID, userId));
    return events.publish({ type: LOGINS_ENDED_EVENT, authIdentityIds });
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
      track(Promise.try(() => announce([id])));
      return;
    }
    let userIds = byTransaction.get(trx);
    if (!userIds) {
      userIds = new Set();
      byTransaction.set(trx, userIds);
      // A Knex transaction's executionPromise settles when it commits or rolls back.
      const announceAll = () => announce(userIds);
      track(Promise.resolve(trx.executionPromise).then(announceAll, announceAll));
    }
    userIds.add(id);
  }

  /**
   * Waits for the announcements started, those of transactions still open included, for at most `timeoutMs` when it
   * is given; true when every one settled, false when some were still being published.
   * @param {{ timeoutMs?: number }} [options]
   */
  async function settled({ timeoutMs } = {}) {
    let timer = null;
    const timedOut = timeoutMs === undefined
      ? null
      : new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs, false);
      });
    try {
      while (announcing.size > 0) {
        const finished = Promise.all(announcing).then(() => true);
        if (!(await (timedOut ? Promise.race([finished, timedOut]) : finished))) return false;
      }
      return true;
    } finally {
      clearTimeout(timer);
    }
  }

  return Object.freeze({
    ended,
    settled
  });
}

export { LOGINS_ENDED_EVENT, LOGIN_ENDINGS_SHUTDOWN_WAIT_MS, NO_LOGIN_ENDINGS, createLoginEndings };
