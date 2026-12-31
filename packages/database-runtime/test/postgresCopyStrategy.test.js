import assert from "node:assert/strict";
import test from "node:test";
import { claimPostgresCopy } from "../src/server/postgresTestDatabaseCopy.js";
import { postgresCopyStrategy } from "../src/server/testDatabaseSnapshots.js";

test("a PostgreSQL copy is made file by file only where the server skips its disk flushes", () => {
  // fsync off (a test server's usual setting): FILE_COPY, the faster copy there.
  assert.equal(postgresCopyStrategy({ version: "180006", fsync: "off" }), " STRATEGY FILE_COPY");
  assert.equal(postgresCopyStrategy({ version: "150000", fsync: "off" }), " STRATEGY FILE_COPY");
  // fsync on: FILE_COPY checkpoints and flushes every file it copies, so the default, WAL_LOG, is kept.
  assert.equal(postgresCopyStrategy({ version: "180006", fsync: "on" }), "");
  // Before PostgreSQL 15 there is no choice to make.
  assert.equal(postgresCopyStrategy({ version: "140011", fsync: "off" }), "");
});

/**
 * A stand-in PostgreSQL server for claimPostgresCopy(): a Knex factory whose statements are recorded, whose advisory
 * locks are held per name until unlocked, and whose databases (`existing`) are made by CREATE DATABASE or a restore and
 * removed by DROP DATABASE. A `DROP DATABASE` of a database that exists never answers when `dropsHang` is set, as one
 * waiting on PostgreSQL's checkpoint under load may not within a test's or an after hook's bound; dropping one that does
 * not exist returns at once, as PostgreSQL's does.
 */
function standInServer({ dropsHang = false, existing = [] } = {}) {
  const statements = [];
  const locks = new Set();
  const databases = new Set(existing);
  const destroyed = [];
  const answer = (sql, [name] = []) => {
    statements.push({ sql, name });
    if (sql.startsWith("DROP DATABASE")) {
      if (!databases.has(name)) return Promise.resolve();
      if (dropsHang) return new Promise(() => {});
      databases.delete(name);
      return Promise.resolve();
    }
    if (sql.startsWith("CREATE DATABASE")) databases.add(name);
    if (sql.includes("pg_database")) return Promise.resolve({ rows: name.filter((each) => databases.has(each)).map((datname) => ({ datname })) });
    if (sql.includes("pg_try_advisory_lock")) {
      const claimed = !locks.has(name);
      locks.add(name);
      return Promise.resolve({ rows: [{ claimed }] });
    }
    if (sql.includes("pg_advisory_unlock")) locks.delete(name);
    return Promise.resolve({ rows: [] });
  };
  const knexFactory = (config) => ({
    raw: (sql, bindings) => ({ connection: () => answer(sql, bindings) }),
    client: { acquireConnection: async () => ({}), releaseConnection: async () => {} },
    destroy: async () => {
      destroyed.push(config.connection.database);
    }
  });
  return { knexFactory, statements, locks, databases, destroyed };
}

/** A test context whose teardown the test runs itself. */
function teardown() {
  const cleanups = [];
  return {
    context: { after: (cleanup) => cleanups.push(cleanup) },
    run: async () => {
      for (const cleanup of cleanups.reverse()) await cleanup();
    }
  };
}

/** Whether `promise` settles within `ms`, leaving no timer behind. */
async function settlesWithin(promise, ms) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([promise.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

const claimOptions = (server, restored, empty = false) => ({
  knexFactory: server.knexFactory,
  connection: { host: "127.0.0.1", database: "app_test" },
  pool: { min: 0, max: 1 },
  // A restore drops the copy and creates it again from the snapshot, as postgres.restore() does.
  restore: async (database) => {
    await server.knexFactory({ connection: {} }).raw("DROP DATABASE IF EXISTS ??", [database]).connection();
    await server.knexFactory({ connection: {} }).raw("CREATE DATABASE ?? TEMPLATE ??", [database, "app_test"]).connection();
    restored.push(database);
  },
  base: "app_test",
  empty
});

test("a claimed PostgreSQL copy's teardown returns without dropping it, so a slow DROP DATABASE never holds the file", async () => {
  const server = standInServer({ dropsHang: true });
  const restored = [];
  const scratch = teardown();
  const { database } = await claimPostgresCopy(scratch.context, claimOptions(server, restored));
  assert.equal(database, "app_test_a");
  assert.deepEqual(restored, ["app_test_a"]);
  const before = server.statements.length;

  assert.equal(await settlesWithin(scratch.run(), 1000), true, "the teardown waits on no DROP DATABASE");
  const sent = server.statements.slice(before).map(({ sql }) => sql);
  assert.equal(sent.some((sql) => sql.startsWith("DROP DATABASE")), false, `the teardown sent ${sent.join("; ")}`);
  // The claim is given up and every connection closed, the copy's and the claim's own.
  assert.deepEqual([...server.locks], []);
  assert.deepEqual(server.destroyed.sort(), ["app_test_a", "postgres"]);
});

test("the next claim takes a copy no teardown left, so it drops no database and waits on no checkpoint", async () => {
  const server = standInServer({ dropsHang: true });
  const restored = [];
  const first = teardown();
  await claimPostgresCopy(first.context, claimOptions(server, restored));
  await first.run();
  assert.deepEqual([...server.databases], ["app_test_a"], "the teardown leaves its copy");
  for (const empty of [false, true]) {
    const next = teardown();
    const claim = claimPostgresCopy(next.context, claimOptions(server, restored, empty));
    assert.equal(await settlesWithin(claim, 1000), true, `a claim${empty ? " of an empty copy" : ""} drops no left copy`);
    const { database } = await claim;
    assert.equal(database, empty ? "app_test_c" : "app_test_b");
    await next.run();
  }
  assert.deepEqual(restored, ["app_test_a", "app_test_b"], "the snapshot is restored into each copy it gives");
});

test("a claim recreates a copy a teardown left only when every free copy was left, from the snapshot or empty", async () => {
  const letters = "abcdefghijklmnopqrstuvwxyz".split("").map((letter) => `app_test_${letter}`);
  const server = standInServer({ existing: letters });
  const restored = [];
  const holder = teardown();
  await claimPostgresCopy(holder.context, claimOptions(server, restored));
  const second = teardown();
  const { database } = await claimPostgresCopy(second.context, claimOptions(server, restored));
  assert.equal(database, "app_test_b", "the first copy no other test holds");
  assert.deepEqual(restored, ["app_test_a", "app_test_b"], "the snapshot is restored into it again");
  await second.run();
  const third = teardown();
  const before = server.statements.length;
  const { database: empty } = await claimPostgresCopy(third.context, claimOptions(server, restored, true));
  assert.equal(empty, "app_test_b");
  assert.deepEqual(server.statements.slice(before).filter(({ sql }) => /^(DROP|CREATE) DATABASE/u.test(sql)),
    [{ sql: "DROP DATABASE IF EXISTS ??", name: "app_test_b" }, { sql: "CREATE DATABASE ??", name: "app_test_b" }]);
  await third.run();
  await holder.run();
});
