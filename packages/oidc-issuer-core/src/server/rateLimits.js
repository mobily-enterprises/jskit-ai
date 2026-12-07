// readable-check: allow no-direct-knex - infrastructure: the accounts hub's fixed-window rate-limit counters (oidc_issuer_rate_limits), each hit counted by one atomic upsert
import { detectDialectFromClient } from "@jskit-ai/database-runtime/shared/dialect";
import { retryDeadlocks } from "@jskit-ai/database-runtime/shared/repositoryOptions";

const RATE_LIMITS_TABLE = "oidc_issuer_rate_limits";

const LIMITS = Object.freeze({
  signInPerIp: { limit: 10, windowSeconds: 60 },
  emailPerAddress: { limit: 5, windowSeconds: 3600 },
  emailPerIp: { limit: 20, windowSeconds: 3600 }
});

/**
 * Fixed-window counters kept in the database, so limits hold across restarts. On a server whose clients all share one
 * address (`sharedAddress`: a browser test server, which every test of its Playwright worker reaches from 127.0.0.1),
 * an address is many people, so only each email address is counted.
 * @param {object} dependencies
 * @param {import("@jskit-ai/database-runtime/server/types").RuntimeKnex} dependencies.knex
 * @param {import("./types.js").HubClock} dependencies.now
 * @param {boolean} [dependencies.sharedAddress]
 */
function createRateLimiter({ knex, now, sharedAddress = false }) {
  const returnsRows = detectDialectFromClient(knex) !== "mysql";

  /**
   * One upsert of the bucket's row, atomic on every database: a new row starts a window at 1, a row whose window
   * ended starts a new one at 1, and any other adds 1, so first hits on two servers at once both count.
   */
  function upsert(db, bucket, current, windowSeconds) {
    const endsAt = new Date(current.getTime() + windowSeconds * 1000);
    return db(RATE_LIMITS_TABLE)
      .insert({ bucket, hits: 1, window_ends_at: endsAt })
      .onConflict("bucket")
      .merge({
        hits: db.raw("case when ??.?? <= ? then 1 else ??.?? + 1 end",
          [RATE_LIMITS_TABLE, "window_ends_at", current, RATE_LIMITS_TABLE, "hits"]),
        window_ends_at: db.raw("case when ??.?? <= ? then ? else ??.?? end",
          [RATE_LIMITS_TABLE, "window_ends_at", current, endsAt, RATE_LIMITS_TABLE, "window_ends_at"])
      });
  }

  /** The bucket's hits after this one. PostgreSQL and SQLite return the row; MySQL reads it back under the upsert's lock. */
  async function countHit(bucket, current, windowSeconds) {
    if (returnsRows) {
      const [row] = await upsert(knex, bucket, current, windowSeconds).returning(["hits"]);
      return Number(row.hits);
    }
    return knex.transaction(async (trx) => {
      await upsert(trx, bucket, current, windowSeconds);
      return Number((await trx(RATE_LIMITS_TABLE).where({ bucket }).first("hits")).hits);
    });
  }

  async function hit(bucket, { limit, windowSeconds }) {
    return retryDeadlocks(async () => (await countHit(bucket, now(), windowSeconds)) <= limit);
  }

  async function signIn(ip) {
    return sharedAddress || hit(`sign-in:${ip}`, LIMITS.signInPerIp);
  }

  async function email(address, ip) {
    const perAddress = await hit(`email:${String(address).toLowerCase()}`, LIMITS.emailPerAddress);
    const perIp = sharedAddress || await hit(`email-ip:${ip}`, LIMITS.emailPerIp);
    return perAddress && perIp;
  }

  async function deleteExpired() {
    return knex(RATE_LIMITS_TABLE).where("window_ends_at", "<=", now()).delete();
  }

  return Object.freeze({
    signIn,
    email,
    deleteExpired
  });
}

export { RATE_LIMITS_TABLE, createRateLimiter };
