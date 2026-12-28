import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import knexFactory from "knex";
import { createKnexMigrationConfig } from "../src/server/knexMigrationConfig.js";
import {
  TestDatabaseMissingError,
  createPackageTestKnex,
  countQueries,
  prepareTestDatabases,
  requireDisposableDatabase,
  requireTestDatabase,
  skipUnlessDialect,
  tableNames,
  testDatabaseNames,
  testDatabaseRun,
  testDatabaseSnapshotKey
} from "../src/server/testDatabases.js";

const connectionEnvironment = Object.freeze({
  APP_ENV: "test",
  DB_HOST: "127.0.0.1",
  DB_NAME: "catalogue",
  DB_USER: "catalogue_user",
  DB_PASSWORD: "secret"
});
const MIGRATION = "exports.up = (knex) => knex.schema.createTable(\"books\", (table) => table.increments());\nexports.down = () => {};\n";

test("a run's test databases are the designated one, then its numbered copies", () => {
  assert.deepEqual(testDatabaseNames("catalogue_test", 1), ["catalogue_test"]);
  assert.deepEqual(testDatabaseNames("catalogue_test", 3), ["catalogue_test", "catalogue_test_1", "catalogue_test_2"]);
});

test("a test database and its copies are never the application's database, staging, production or the other test database", () => {
  const environment = { ...connectionEnvironment, TEST_DB_NAME: "catalogue_test", BROWSER_TEST_DB_NAME: "catalogue_browser" };
  assert.equal(requireDisposableDatabase(environment, "TEST_DB_NAME", 4), "catalogue_test");
  assert.equal(requireDisposableDatabase(environment, "BROWSER_TEST_DB_NAME", 4), "catalogue_browser");
  for (const [overrides, variable, count, message] of [
    [{ TEST_DB_NAME: "" }, "TEST_DB_NAME", 1, /must name a disposable test database/u],
    [{ TEST_DB_NAME: "catalogue-test" }, "TEST_DB_NAME", 1, /must name a disposable test database/u],
    // A name too long says how long it is: a test's own database named after TEST_DB_NAME may be the one refused.
    [{ TEST_DB_NAME: `${"c".repeat(46)}_r1` }, "TEST_DB_NAME", 1,
      new RegExp(`^TEST_DB_NAME, ${"c".repeat(46)}_r1, is 49 characters: it must name a disposable test database: letters, digits and _, at most 48 characters\\.$`, "u")],
    [{ TEST_DB_NAME: "Catalogue" }, "TEST_DB_NAME", 1, /DB_NAME, DATABASE_URL, STAGING_DB_NAME and PRODUCTION_DB_NAME \(catalogue\)/u],
    [{ DB_NAME: "", DATABASE_URL: "mysql://u:p@db/catalogue_test" }, "TEST_DB_NAME", 1, /DATABASE_URL/u],
    [{ PRODUCTION_DB_NAME: "catalogue_test_2" }, "TEST_DB_NAME", 3, /PRODUCTION_DB_NAME \(catalogue_test_2\)/u],
    [{ STAGING_DB_NAME: "catalogue_test_1" }, "TEST_DB_NAME", 2, /STAGING_DB_NAME and PRODUCTION_DB_NAME \(catalogue_test_1\)/u],
    [{ BROWSER_TEST_DB_NAME: "catalogue_test" }, "TEST_DB_NAME", 1, /the other test database/u],
    [{ BROWSER_TEST_DB_NAME: "catalogue_test_1" }, "TEST_DB_NAME", 2, /the other test database/u],
    [{ TEST_DB_NAME: "catalogue_browser_2" }, "BROWSER_TEST_DB_NAME", 1, /the other test database/u],
    [{ APP_ENV: "staging", NODE_ENV: "production" }, "TEST_DB_NAME", 1, /^Test databases are never prepared when APP_ENV is staging\.$/u],
    [{ APP_ENV: "production", NODE_ENV: "production" }, "TEST_DB_NAME", 1, /when APP_ENV is production/u],
    [{ APP_ENV: "" }, "TEST_DB_NAME", 1, /^APP_ENV is not set/u]
  ]) {
    assert.throws(() => requireDisposableDatabase({ ...environment, ...overrides }, variable, count), { message },
      JSON.stringify(overrides));
  }
  // The database the Knex configuration connects to, whatever the environment says.
  assert.throws(() => requireDisposableDatabase({ ...environment, DB_NAME: "" }, "TEST_DB_NAME", 2, { connected: "Catalogue_Test_1" }),
    /PRODUCTION_DB_NAME \(catalogue_test_1\)/u);
});

test("package data tests on PostgreSQL, MySQL and MariaDB never run in staging or production, before any connection", async (context) => {
  for (const DB_CLIENT of ["pg", "mysql2"]) {
    for (const APP_ENV of ["staging", "production"]) {
      await assert.rejects(
        createPackageTestKnex(context, { environment: { ...connectionEnvironment, DB_CLIENT, APP_ENV, NODE_ENV: "production" } }),
        { message: `Package data tests never run when APP_ENV is ${APP_ENV}.` }
      );
    }
  }
});

test("a package data test on PostgreSQL, MySQL or MariaDB without TEST_DB_NAME fails before any connection", async (context) => {
  for (const DB_CLIENT of ["pg", "mysql2"]) {
    await assert.rejects(createPackageTestKnex(context, { environment: { ...connectionEnvironment, DB_CLIENT } }), (error) =>
      error instanceof TestDatabaseMissingError && error.message === "TEST_DB_NAME is not set; data tests never skip.");
  }
});

test("the snapshot key changes when a migration changes, is added or is renamed, and only then", async (context) => {
  const appRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-test-databases-"));
  context.after(() => rm(appRoot, { recursive: true, force: true }));
  await mkdir(path.join(appRoot, "migrations", "constraints"), { recursive: true });
  await writeFile(path.join(appRoot, "migrations", "20200101000000_books.cjs"), MIGRATION);
  const knexConfig = createKnexMigrationConfig({ client: "pg", environment: connectionEnvironment, appRoot });

  const first = await testDatabaseSnapshotKey(knexConfig);
  assert.match(first.key, /^[0-9a-f]{32}$/u);
  assert.deepEqual(first.migrations, ["20200101000000_books.cjs"]);
  assert.deepEqual(await testDatabaseSnapshotKey(knexConfig), first);

  const keys = new Set([first.key]);
  await writeFile(path.join(appRoot, "migrations", "20200101000000_books.cjs"), MIGRATION.replace("increments()", "increments(\"book_id\")"));
  keys.add((await testDatabaseSnapshotKey(knexConfig)).key);
  await writeFile(path.join(appRoot, "migrations", "constraints", "20200102000000_books_index.cjs"), MIGRATION);
  const added = await testDatabaseSnapshotKey(knexConfig);
  keys.add(added.key);
  assert.deepEqual(added.migrations, ["20200101000000_books.cjs", "20200102000000_books_index.cjs"]);
  await rename(
    path.join(appRoot, "migrations", "20200101000000_books.cjs"),
    path.join(appRoot, "migrations", "20200101000001_books.cjs")
  );
  keys.add((await testDatabaseSnapshotKey(knexConfig)).key);
  keys.add((await testDatabaseSnapshotKey({ ...knexConfig, client: "mysql2" })).key);
  assert.equal(keys.size, 5);

  // Installing other packages can change what their migrations' helpers build.
  const before = await testDatabaseSnapshotKey(knexConfig, { appRoot });
  await writeFile(path.join(appRoot, "package-lock.json"), "{\"lockfileVersion\":3}\n");
  const locked = await testDatabaseSnapshotKey(knexConfig, { appRoot });
  assert.notEqual(locked.key, before.key);
  assert.deepEqual(await testDatabaseSnapshotKey(knexConfig, { appRoot }), locked);

  // A schema build's own files join the key: a changed baseline takes a new snapshot.
  await writeFile(path.join(appRoot, "baseline.sql"), "CREATE TABLE shelves (id INT);\n");
  const built = await testDatabaseSnapshotKey(knexConfig, { appRoot, schemaFiles: ["baseline.sql"] });
  assert.notEqual(built.key, locked.key);
  assert.deepEqual(built.migrations, locked.migrations);
  assert.deepEqual(await testDatabaseSnapshotKey(knexConfig, { appRoot, schemaFiles: ["baseline.sql"] }), built);
  await writeFile(path.join(appRoot, "baseline.sql"), "CREATE TABLE shelves (id BIGINT);\n");
  assert.notEqual((await testDatabaseSnapshotKey(knexConfig, { appRoot, schemaFiles: ["baseline.sql"] })).key, built.key);
});

test("with no usable test database, a run's test files run one at a time on the connected database", async () => {
  const knexConfig = createKnexMigrationConfig({ client: "mysql2", environment: connectionEnvironment, appRoot: "/srv/catalogue" });
  for (const [environment, reason] of [
    [connectionEnvironment, /TEST_DB_NAME is not set/u],
    [{ ...connectionEnvironment, TEST_DB_NAME: "CATALOGUE" }, /the connected database is TEST_DB_NAME \(CATALOGUE\)/u]
  ]) {
    const run = await testDatabaseRun({ knexConfig, environment, count: 4 });
    assert.equal(run.concurrency, 1);
    assert.deepEqual(run.env, {});
    assert.equal(run.preload, "");
    assert.match(run.summary, /^test files run one at a time on the connected database: /u);
    assert.match(run.summary, reason);
    // The run asked for 4 at once and got 1: it says why, for the runner to report and fail on.
    assert.equal(run.asked, 4);
    assert.match(run.shortfall, reason);
    // A run that asked for one file at a time lost nothing.
    const alone = await testDatabaseRun({ knexConfig, environment, count: 1 });
    assert.equal(alone.asked, 1);
    assert.equal(alone.shortfall, "");
  }
});

const JSKIT_CLI = fileURLToPath(new URL("../../../tooling/jskit-catalog/scripts/jskit.mjs", import.meta.url));
const REPO_NODE_MODULES = fileURLToPath(new URL("../../../node_modules", import.meta.url));

test("a jskit test --databases run whose databases let fewer files run at once than the budget says so at its start and end, and fails", async (context) => {
  const appRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-test-databases-short-"));
  context.after(() => rm(appRoot, { recursive: true, force: true }));
  await mkdir(path.join(appRoot, "migrations"));
  await mkdir(path.join(appRoot, "test"));
  await mkdir(path.join(appRoot, "node_modules"));
  await symlink(path.join(REPO_NODE_MODULES, "@jskit-ai"), path.join(appRoot, "node_modules", "@jskit-ai"), "dir");
  await symlink(path.join(REPO_NODE_MODULES, "knex"), path.join(appRoot, "node_modules", "knex"), "dir");
  await writeFile(path.join(appRoot, "package.json"), JSON.stringify({ name: "short-fixture", type: "module", private: true }));
  await writeFile(path.join(appRoot, "knexfile.js"), "import { createKnexMigrationConfig } from " +
    "\"@jskit-ai/database-runtime/server/knexMigrationConfig\";\nexport default createKnexMigrationConfig({ client: \"mysql2\", " +
    "environment: process.env });\n");
  for (const name of ["a", "b"]) {
    await writeFile(path.join(appRoot, "test", `${name}.test.js`), `import test from "node:test";\ntest("${name}", () => {});\n`);
  }
  // No TEST_DB_NAME: preparing it needs no database server, since the run never reaches one. Only PATH, the temporary
  // folder and the run's network guard (NODE_OPTIONS preloads it) come from this process, never the shell's other
  // settings and keys.
  const inherited = ["PATH", "TMPDIR", "NODE_OPTIONS", "JSKIT_TEST_NETWORK_GUARD"].filter((name) => process.env[name] !== undefined);
  const environment = { ...Object.fromEntries(inherited.map((name) => [name, process.env[name]])), ...connectionEnvironment };
  const run = (budget) => new Promise((resolve) => {
    execFile(process.execPath, [JSKIT_CLI, "test", "--databases"], {
      cwd: appRoot, env: { ...environment, V64_TEST_CONCURRENCY: String(budget) }
    }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stderr }));
  });

  // A budget of 2 and two files: one at a time loses half the run's concurrency, so the run fails once its tests pass.
  const short = await run(2);
  const said = /jskit test: test files run 1 at a time, not the 2 this machine's test budget allows: TEST_DB_NAME is not set\./gu;
  assert.equal(short.stderr.match(said)?.length, 2, short.stderr);
  assert.match(short.stderr, /`<TEST_DB_NAME>_1`/u, "it names the copies the database user must be able to create");
  assert.match(short.stderr, /jskit test: the run fails: its test databases cost it concurrency\./u);
  assert.equal(short.code, 1, short.stderr);

  // With a budget of one, one at a time is the plan: it is said once, and the run passes.
  const planned = await run(1);
  assert.match(planned.stderr, /test files run one at a time on the connected database: TEST_DB_NAME is not set/u);
  assert.doesNotMatch(planned.stderr, /the run fails/u);
  assert.equal(planned.code, 0, planned.stderr);
});

test("a test database copy named like a protected database fails the run instead of running on it", async () => {
  const knexConfig = createKnexMigrationConfig({ client: "mysql2", environment: connectionEnvironment, appRoot: "/srv/catalogue" });
  const environment = { ...connectionEnvironment, TEST_DB_NAME: "catalogue_test", PRODUCTION_DB_NAME: "catalogue_test_1" };
  await assert.rejects(testDatabaseRun({ knexConfig, environment, count: 4 }), /PRODUCTION_DB_NAME \(catalogue_test_1\)/u);
});

test("test databases are never prepared while PROD_DB_NAME or AUTH_LOCAL_FILE_PRODUCTION_ACK is set, naming what replaced it",
  async () => {
    const knexConfig = createKnexMigrationConfig({ client: "mysql2", environment: connectionEnvironment, appRoot: "/srv/catalogue" });
    for (const [retired, message] of [
      [{ PROD_DB_NAME: "catalogue" }, "PROD_DB_NAME is no longer read: name that database in STAGING_DB_NAME (your Staging " +
        "database) or PRODUCTION_DB_NAME (your Production database)."],
      [{ AUTH_LOCAL_FILE_PRODUCTION_ACK: "true" }, "AUTH_LOCAL_FILE_PRODUCTION_ACK is no longer read: set " +
        "AUTH_LOCAL_FILE_STAGING_OR_PRODUCTION_ACK=true instead, which the local file auth backend needs in staging and " +
        "production."]
    ]) {
      const named = { ...connectionEnvironment, TEST_DB_NAME: "catalogue_test", ...retired };
      assert.throws(() => requireDisposableDatabase(named, "TEST_DB_NAME", 2), { message });
      assert.throws(() => requireDisposableDatabase({ ...named, BROWSER_TEST_DB_NAME: "catalogue_browser" },
        "BROWSER_TEST_DB_NAME", 2), { message }, "a browser run's preparation");
      await assert.rejects(prepareTestDatabases({ knexConfig, environment: named, count: 2 }), { message });
      await assert.rejects(testDatabaseRun({ knexConfig, environment: named, count: 2 }), { message });
      // Before a run decides to go one file at a time on the connected database, too.
      await assert.rejects(testDatabaseRun({ knexConfig, environment: { ...connectionEnvironment, ...retired }, count: 2 }),
        { message });
    }
  });

test("countQueries() records each statement a piece of work sends, so a read per row stands out from a batched read", async () => {
  const knex = knexFactory({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });
  try {
    await knex.schema.createTable("books", (table) => { table.increments("id"); table.string("title"); });
    await knex("books").insert(Array.from({ length: 30 }, (_, index) => ({ title: `Book ${index + 1}` })));
    const ids = await knex("books").orderBy("id").pluck("id");
    const titleEach = (some) => countQueries(knex, async () => {
      const titles = [];
      for (const id of some) titles.push((await knex("books").where({ id }).first("title")).title);
      return titles;
    });
    const titlesAtOnce = (some) => countQueries(knex, () => knex("books").whereIn("id", some).orderBy("id").pluck("title"));

    const few = await titleEach(ids.slice(0, 3));
    assert.deepEqual(few, {
      result: ["Book 1", "Book 2", "Book 3"],
      count: 3,
      queries: Array(3).fill("select `title` from `books` where `id` = ? limit ?")
    });
    assert.equal((await titleEach(ids)).count, 30);
    assert.deepEqual([(await titlesAtOnce(ids.slice(0, 3))).count, (await titlesAtOnce(ids)).count], [1, 1]);

    // A transaction's statements reach the Knex instance it was opened from; counting on the transaction works too.
    const inTransaction = await countQueries(knex, () => knex.transaction(async (trx) => {
      const own = await countQueries(trx, () => trx("books").where({ id: ids[0] }).first("title"));
      assert.equal(own.count, 1);
      return own.result;
    }));
    assert.deepEqual(inTransaction.result, { title: "Book 1" });
    assert.deepEqual(inTransaction.queries, ["BEGIN;", "select `title` from `books` where `id` = ? limit ?", "COMMIT;"]);

    // Only the work's own statements count: work running beside it, such as another test or a background loop, is
    // left out, even while the work waits for it.
    let wake;
    const beside = new Promise((resolve) => { wake = resolve; }).then(() => knex("books").count({ books: "*" }));
    const alone = await countQueries(knex, async () => {
      wake();
      await beside;
      return knex("books").where({ id: ids[0] }).first("title");
    });
    assert.deepEqual(alone.queries, ["select `title` from `books` where `id` = ? limit ?"]);

    // Counting ends with the work, failed work included.
    const listeners = knex.listenerCount("query");
    await assert.rejects(countQueries(knex, async () => {
      await knex("books").count({ books: "*" });
      throw new Error("stopped");
    }), /stopped/u);
    assert.equal(knex.listenerCount("query"), listeners);
  } finally {
    await knex.destroy();
  }
});

test("a data test without a test database fails instead of skipping", () => {
  for (const environment of [{}, { TEST_DB_NAME: "  " }]) {
    assert.throws(() => requireTestDatabase(environment), (error) =>
      error instanceof TestDatabaseMissingError && error.message === "TEST_DB_NAME is not set; data tests never skip.");
  }
  assert.equal(requireTestDatabase({ TEST_DB_NAME: " catalogue_test " }), "catalogue_test");
});

test("skipUnlessDialect() skips a data test only on a run for another explicit DB_CLIENT, and fails one without TEST_DB_NAME", () => {
  const run = (dialect, environment) => skipUnlessDialect(dialect, environment);
  // Its own database's run, or a run that names none: the test runs.
  for (const [dialect, environment] of [
    ["pg", { DB_CLIENT: "pg", TEST_DB_NAME: "catalogue_test" }],
    ["pg", { TEST_DB_NAME: "catalogue_test" }],
    ["pg", { DB_CLIENT: " ", TEST_DB_NAME: "catalogue_test" }],
    ["mysql2", { DB_CLIENT: "mysql2", TEST_DB_NAME: "catalogue_test" }],
    ["mysql2", { TEST_DB_NAME: "catalogue_test" }]
  ]) {
    assert.equal(run(dialect, environment), false, JSON.stringify([dialect, environment]));
  }
  // Another explicit database's run, with or without TEST_DB_NAME: skipped, saying which test on which run.
  assert.equal(run("pg", { DB_CLIENT: "mysql2", TEST_DB_NAME: "catalogue_test" }), "a PostgreSQL test, on a mysql2 run");
  assert.equal(run("pg", { DB_CLIENT: "mysql2" }), "a PostgreSQL test, on a mysql2 run");
  assert.equal(run("pg", { DB_CLIENT: "better-sqlite3" }), "a PostgreSQL test, on a better-sqlite3 run");
  assert.equal(run("mysql2", { DB_CLIENT: "pg" }), "a MySQL or MariaDB test, on a pg run");
  // A test that would run, with no test database: it fails, never skips.
  for (const [dialect, environment] of [["pg", {}], ["pg", { DB_CLIENT: "pg" }], ["mysql2", { DB_CLIENT: "mysql2", TEST_DB_NAME: " " }]]) {
    assert.throws(() => run(dialect, environment), (error) => error instanceof TestDatabaseMissingError,
      JSON.stringify([dialect, environment]));
  }
  // A dialect it does not know is a mistake in the test, never a skip.
  assert.throws(() => run("postgres", { DB_CLIENT: "pg", TEST_DB_NAME: "catalogue_test" }),
    { message: "skipUnlessDialect() takes the DB_CLIENT a data test runs on, pg or mysql2, and was given postgres." });
});

test("tableNames() reads PostgreSQL's tables under each name Knex gives its client", async () => {
  for (const client of ["pg", "postgres", "postgresql"]) {
    const statements = [];
    const knex = {
      client: { config: { client } },
      async raw(sql) {
        statements.push(sql);
        return { rows: [{ name: "shelves" }, { name: "books" }] };
      }
    };
    assert.deepEqual(await tableNames(knex), ["books", "shelves"], client);
    assert.match(statements[0], /information_schema\.tables WHERE table_schema = current_schema\(\)/u, client);
  }
});

test("tableNames() lists a database's own tables, sorted, without SQLite's internal ones", async () => {
  const knex = knexFactory({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });
  try {
    await knex.schema.createTable("shelves", (table) => table.increments("id"));
    await knex.schema.createTable("books", (table) => table.increments("id"));
    assert.deepEqual(await tableNames(knex), ["books", "shelves"]);
  } finally {
    await knex.destroy();
  }
});

test("a copy drop that cannot reach the server answers why instead of throwing", async (context) => {
  const { dropTestDatabaseCopies } = await import("../src/server/testDatabaseCopies.js");
  // A server of the test's own that ends each connection at once, as a database server going down does.
  const { createServer } = await import("node:net");
  const server = createServer((socket) => socket.destroy());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const answers = {};
  for (const client of ["mysql2", "pg"]) {
    answers[client] = await dropTestDatabaseCopies(
      { client, connection: { host: "127.0.0.1", port, user: "test", password: "test", database: "app_test" } },
      "app_test"
    );
  }
  assert.deepEqual(answers, {
    mysql2: "could not drop the copies of app_test: PROTOCOL_CONNECTION_LOST",
    pg: "could not drop the copies of app_test: Connection terminated unexpectedly"
  });
});

test("dropPreparedTestDatabaseCopies() runs each remembered name's drop once, then forgets them", async (context) => {
  const { PREPARED_DROPS, dropPreparedTestDatabaseCopies, rememberTestDatabaseCopies } =
    await import("../src/server/testDatabaseCopies.js");
  // This test's own list of remembered names, so no other test's preparation is dropped.
  const previous = globalThis[PREPARED_DROPS];
  globalThis[PREPARED_DROPS] = new Map();
  context.after(() => { globalThis[PREPARED_DROPS] = previous; });
  // A port nothing listens on: a server of the test's own, closed once it has one, so each drop is refused at once.
  const { createServer } = await import("node:net");
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  const connection = { host: "127.0.0.1", port, user: "test", password: "test" };
  rememberTestDatabaseCopies({ client: "mysql2", connection: { ...connection, database: "app_test" } }, "app_test");
  rememberTestDatabaseCopies({ client: "pg", connection: { ...connection, database: "app_other" } }, "app_other");
  rememberTestDatabaseCopies({ client: "mysql2", connection: { ...connection, database: "app_test" } }, "app_test");

  // Two answers for three remembrances: app_test's second replaced its first.
  assert.deepEqual((await dropPreparedTestDatabaseCopies()).sort(), [
    "could not drop the copies of app_other: ECONNREFUSED",
    "could not drop the copies of app_test: ECONNREFUSED"
  ]);
  assert.deepEqual(await dropPreparedTestDatabaseCopies(), [], "a second call drops nothing");
});

test("a test database's copies are its numbered and lettered ones, never itself, its snapshot or another name's", async () => {
  const { isTestDatabaseCopy } = await import("../src/server/testDatabaseCopies.js");
  for (const copy of ["app_test_1", "app_test_4", "app_test_15", "app_test_a", "app_test_z"]) {
    assert.equal(isTestDatabaseCopy("app_test", copy), true, copy);
  }
  for (const other of ["app_test", "app_test_0", "app_test_snapshot", "app_test_1x", "app_test_ab", "app_test_01", "app_testing_1",
    "app_browser_test_1", "app_test_1_1", "other_app_test_1"]) {
    assert.equal(isTestDatabaseCopy("app_test", other), false, other);
  }
});
