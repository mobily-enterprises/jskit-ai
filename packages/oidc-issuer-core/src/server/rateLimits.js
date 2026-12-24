// readable-check: allow no-direct-knex - infrastructure: the accounts hub's fixed-window rate-limit counters (oidc_issuer_rate_limits), each hit counted by one atomic upsert
import { isIPv4, isIPv6 } from "node:net";
import { detectDialectFromClient } from "@jskit-ai/database-runtime/shared/dialect";
import { retryDeadlocks } from "@jskit-ai/database-runtime/shared/repositoryOptions";

const RATE_LIMITS_TABLE = "oidc_issuer_rate_limits";

const LIMITS = Object.freeze({
  signInPerIp: { limit: 10, windowSeconds: 60 },
  emailPerAddress: { limit: 5, windowSeconds: 3600 },
  emailPerIp: { limit: 20, windowSeconds: 3600 }
});

/** The eight 16-bit groups of an IPv6 address, its zone dropped and an embedded IPv4 tail read as two groups. */
function ipv6Groups(address) {
  let text = address.split("%")[0].toLowerCase();
  const tail = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/u.exec(text);
  if (tail) {
    const [a, b, c, d] = tail.slice(1).map(Number);
    text = `${text.slice(0, tail.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, rest] = text.split("::");
  const headGroups = head ? head.split(":") : [];
  const restGroups = rest === undefined ? [] : (rest ? rest.split(":") : []);
  const zeros = rest === undefined ? [] : Array(8 - headGroups.length - restGroups.length).fill("0");
  return [...headGroups, ...zeros, ...restGroups].map((group) => parseInt(group, 16));
}

/**
 * The address a client is counted by: an IPv4 address as it is, an IPv4-mapped IPv6 address as its IPv4 address, and
 * any other IPv6 address by its /64 network, which one client can send each request from another address of.
 * @param {string} ip
 */
function addressBucket(ip) {
  const address = String(ip);
  if (isIPv4(address) || !isIPv6(address.split("%")[0])) return address;
  const groups = ipv6Groups(address);
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join(".");
  }
  return `${groups.slice(0, 4).map((group) => group.toString(16)).join(":")}::/64`;
}

/**
 * Fixed-window counters kept in the database, so limits hold across restarts. On a server whose clients all share one
 * address (`sharedAddress`: a browser test server, which every test of its Playwright worker reaches from 127.0.0.1),
 * an address is many people, so only each email address is counted. An address is counted as addressBucket says.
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
    return sharedAddress || hit(`sign-in:${addressBucket(ip)}`, LIMITS.signInPerIp);
  }

  async function email(address, ip) {
    const perAddress = await hit(`email:${String(address).toLowerCase()}`, LIMITS.emailPerAddress);
    const perIp = sharedAddress || await hit(`email-ip:${addressBucket(ip)}`, LIMITS.emailPerIp);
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
