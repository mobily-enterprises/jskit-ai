// readable-check: allow no-direct-knex - infrastructure: the shared rate-limit counters (http_rate_limits), each hit counted by one atomic upsert
import { createHash } from "node:crypto";
import { detectDialectFromClient } from "../shared/dialect.js";
import { retryDeadlocks } from "../shared/repositoryOptions.js";

const RATE_LIMITS_TABLE = "http_rate_limits";
// How often each server deletes the windows that ended.
const CLEANUP_EVERY_MS = 5 * 60_000;

/** @param {string} bucket */
function toBucketKey(bucket) {
  return createHash("sha256").update(bucket).digest("hex");
}

/**
 * Routes' rate-limit counts kept in the application's database, so every server of the application counts in the same
 * rows: the `runtime.http.rate-limits` capability. A hit is one upsert of its bucket's row, atomic on every database:
 * a new row starts a window at 1, a row whose window ended starts a new one at 1, and any other adds 1, so two hits at
 * once, on any servers, both count. PostgreSQL and SQLite return the row the upsert left; on MySQL and MariaDB the same
 * transaction reads it back while the upsert's row lock keeps every other hit out. Each server deletes the windows that
 * ended every CLEANUP_EVERY_MS, through the index on their end; a window that ended and was not yet deleted is
 * started again by its next hit. Windows are measured by each server's clock.
 * @param {object} dependencies
 * @param {import("./types.js").RuntimeKnex} dependencies.knex
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 * @param {() => number} [dependencies.now]
 */
function createDatabaseRateLimits({ knex, logger, now = () => Date.now() }) {
  const returnsRows = detectDialectFromClient(knex) !== "mysql";
  let timer = null;
  let cleanup = Promise.resolve();

  function upsert(db, key, current, windowMs) {
    const endsAt = current + windowMs;
    return db(RATE_LIMITS_TABLE)
      .insert({ bucket: key, hits: 1, expires_at_ms: endsAt })
      .onConflict("bucket")
      .merge({
        hits: db.raw("case when ??.?? <= ? then 1 else ??.?? + 1 end",
          [RATE_LIMITS_TABLE, "expires_at_ms", current, RATE_LIMITS_TABLE, "hits"]),
        expires_at_ms: db.raw("case when ??.?? <= ? then ? else ??.?? end",
          [RATE_LIMITS_TABLE, "expires_at_ms", current, endsAt, RATE_LIMITS_TABLE, "expires_at_ms"])
      });
  }

  async function countHit(key, current, windowMs) {
    if (returnsRows) {
      const [row] = await upsert(knex, key, current, windowMs).returning(["hits", "expires_at_ms"]);
      return row;
    }
    return knex.transaction(async (trx) => {
      await upsert(trx, key, current, windowMs);
      return trx(RATE_LIMITS_TABLE).where({ bucket: key }).first("hits", "expires_at_ms");
    });
  }

  /**
   * Counts one hit on `bucket`, starting a window of `windowMs` when it has none or its last one ended.
   * @param {string} bucket
   * @param {number} windowMs
   * @returns {Promise<import("@jskit-ai/kernel/server/types").RateLimitHit>}
   */
  async function hit(bucket, windowMs) {
    const key = toBucketKey(bucket);
    return retryDeadlocks(async () => {
      const current = now();
      const row = await countHit(key, current, windowMs);
      return Object.freeze({
        hits: Number(row.hits),
        ttlMs: Math.max(0, Number(row.expires_at_ms) - current)
      });
    });
  }

  /** Deletes the windows that have ended, and answers how many. */
  async function deleteExpired() {
    return knex(RATE_LIMITS_TABLE).where("expires_at_ms", "<=", now()).delete();
  }

  /** Deletes the windows that have ended; a failed run is logged, and the next one retries it. */
  async function runOnce() {
    try {
      await deleteExpired();
    } catch (error) {
      logger.warn({ error }, "Deleting the rate-limit windows that ended failed; the next run retries it.");
    }
  }

  /** Starts deleting the windows that ended every CLEANUP_EVERY_MS. */
  function start() {
    timer = setInterval(() => {
      cleanup = runOnce();
    }, CLEANUP_EVERY_MS).unref();
  }

  /** Stops the cleanup, waiting for a run in progress. */
  async function stop() {
    clearInterval(timer);
    await cleanup;
  }

  return Object.freeze({
    hit,
    deleteExpired,
    start,
    stop
  });
}

export { RATE_LIMITS_TABLE, createDatabaseRateLimits };
