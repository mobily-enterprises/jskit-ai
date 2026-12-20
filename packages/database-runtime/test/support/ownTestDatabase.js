// A database of a test's own, for a MySQL or MariaDB test that prepares test databases itself (a run of its own, with
// its snapshot `_0` and copies): one of TEST_DB_NAME's 26 lettered copies, `<TEST_DB_NAME>_a` to `_z`, claimed as a
// package data test claims one (createPackageTestKnex()), so no other test, in this run or another on the same
// server, uses it at once. The names the test prepares then start with `<TEST_DB_NAME>_`, which a database user's
// grant on `<TEST_DB_NAME>\_%` covers. A test database name is at most 48 characters (requireDisposableDatabase()), and
// a lettered copy adds 2 to TEST_DB_NAME's, so a TEST_DB_NAME of more than 46 leaves no room for one: the test refuses
// before it claims anything, naming the limit. JSKIT's own names after a test database name (`_0`, the numbered copies,
// the lettered copies, PostgreSQL's `_snapshot`) fit MySQL's 64 characters and PostgreSQL's 63 after any 48.
import { createPackageTestKnex, requireTestDatabase } from "../../src/server/testDatabases.js";

const NAME_LIMIT = 48;
const LETTERED_SUFFIX = "_a".length;

/** The test database whose lettered copies a test claims: TEST_DB_NAME, or the run's designated one it is a copy of. */
function claimedFrom(environment) {
  const testDatabase = requireTestDatabase(environment);
  const designated = String(environment.JSKIT_DESIGNATED_TEST_DB_NAME || "").trim();
  const numbered = designated && testDatabase.startsWith(`${designated}_`) &&
    /^[0-9]+$/u.test(testDatabase.slice(designated.length + 1));
  return numbered ? designated : testDatabase;
}

/**
 * Refuses a TEST_DB_NAME too long for a database of a test's own (see the top), naming the limit.
 * @param {Record<string, string | undefined>} environment
 */
function requireRoomForOwnTestDatabase(environment) {
  const base = claimedFrom(environment);
  if (base.length + LETTERED_SUFFIX <= NAME_LIMIT) return base;
  throw new Error(`This test prepares a test database of its own, a lettered copy of ${base} (${base}_a), and a test ` +
    `database name is at most ${NAME_LIMIT} characters: TEST_DB_NAME must be at most ${NAME_LIMIT - LETTERED_SUFFIX} ` +
    `characters for it, and ${base} is ${base.length}.`);
}

/**
 * Claims a database of the test's own (see the top) and answers its name. After the test, `teardown(name)` runs first,
 * for what the test made beside it (its snapshot and copies) and its other cleanup, then the claimed copy is dropped
 * and given up; `name` is undefined when the test refused or the claim failed, so the other cleanup still runs.
 * @param {import("node:test").TestContext} context
 * @param {(name: string | undefined) => Promise<unknown>} teardown
 * @param {Record<string, string | undefined>} [environment]
 * @returns {Promise<string>}
 */
async function ownTestDatabase(context, teardown, environment = process.env) {
  let name;
  context.after(() => teardown(name));
  requireRoomForOwnTestDatabase(environment);
  const claim = await createPackageTestKnex(context, { environment: { ...environment, DB_CLIENT: "mysql2" } });
  name = claim.client.config.connection.database;
  return name;
}

export { ownTestDatabase, requireRoomForOwnTestDatabase };
