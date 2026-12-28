import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import knexFactory from "knex";
import { prepareDatabaseFromApp, runDatabaseSetup } from "../src/server/databaseSetup.js";

function fakeKnex({ migrationResult = [3, ["users.cjs"]] } = {}) {
  const calls = [];
  const transaction = Object.freeze({ id: "transaction" });
  const knex = function knex() {};
  knex.migrate = {
    async latest() {
      calls.push("migrate");
      return migrationResult;
    }
  };
  knex.transaction = async (callback) => {
    calls.push("transaction:start");
    await callback(transaction);
    calls.push("transaction:commit");
  };
  return { calls, knex, transaction };
}

test("runDatabaseSetup migrates before one explicit app seed transaction", async () => {
  const { calls, knex, transaction } = fakeKnex();
  const environment = { DB_NAME: "session_database" };

  const result = await runDatabaseSetup({
    knex,
    appRoot: "/srv/session/source",
    environment,
    async seed(context) {
      calls.push("seed");
      assert.equal(context.knex, transaction);
      assert.equal(context.appRoot, "/srv/session/source");
      assert.equal(context.environment, environment);
    }
  });

  assert.deepEqual(calls, ["migrate", "transaction:start", "seed", "transaction:commit"]);
  assert.deepEqual(result, {
    batch: 3,
    migrations: ["users.cjs"],
    seeded: true
  });
});

test("runDatabaseSetup supports applications with no seed operation", async () => {
  const { calls, knex } = fakeKnex({ migrationResult: [0, []] });

  assert.deepEqual(await runDatabaseSetup({ knex, environment: {} }), {
    batch: 0,
    migrations: [],
    seeded: false
  });
  assert.deepEqual(calls, ["migrate"]);
});

test("runDatabaseSetup rejects a non-function seed", async () => {
  const { knex } = fakeKnex();
  await assert.rejects(
    () => runDatabaseSetup({ knex, seed: "seed", environment: {} }),
    /seed must be a function/u
  );
});

test("runDatabaseSetup requires the application's environment", async () => {
  const { calls, knex } = fakeKnex();
  await assert.rejects(() => runDatabaseSetup({ knex, seed() {} }), /requires the application's environment/u);
  assert.deepEqual(calls, [], "Nothing is migrated");
});

// The application's own knex, which prepareDatabaseFromApp() loads from the app's folder: the real Knex, on a SQLite file
// in the app instead of the server the config names, recording the config it was given and each destroy.
const REAL_KNEX = createRequire(import.meta.url).resolve("knex");

async function appWithMigrations(context) {
  const appRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-prepare-database-"));
  context.after(() => rm(appRoot, { recursive: true, force: true }));
  const packageRoot = path.join(appRoot, "node_modules", "@example", "shelves-core");
  await mkdir(path.join(appRoot, "migrations"), { recursive: true });
  await mkdir(path.join(packageRoot, "migrations"), { recursive: true });
  await mkdir(path.join(appRoot, "node_modules", "knex"), { recursive: true });
  await writeFile(path.join(appRoot, "package.json"), JSON.stringify({ name: "prepare-app", private: true,
    dependencies: { "@example/shelves-core": "1.0.0" } }));
  await writeFile(path.join(packageRoot, "package.json"), JSON.stringify({ name: "@example/shelves-core", version: "1.0.0",
    jskit: { kind: "runtime", migrations: { directories: ["migrations"] } } }));
  await writeFile(path.join(packageRoot, "migrations", "20260101000000_shelves.cjs"),
    "exports.up = (knex) => knex.schema.createTable(\"shelves\", (table) => table.increments(\"id\"));\nexports.down = () => {};\n");
  await writeFile(path.join(appRoot, "migrations", "20260102000000_books.cjs"),
    "exports.up = (knex) => knex.schema.createTable(\"books\", (table) => { table.increments(\"id\"); table.string(\"title\"); });\n" +
    "exports.down = () => {};\n");
  const filename = path.join(appRoot, "app.sqlite");
  await writeFile(path.join(appRoot, "node_modules", "knex", "package.json"), JSON.stringify({ name: "knex", main: "index.js" }));
  await writeFile(path.join(appRoot, "node_modules", "knex", "index.js"), [
    `const real = require(${JSON.stringify(REAL_KNEX)});`,
    "module.exports = function knex(config) {",
    "  const opened = { config, destroyed: 0 };",
    "  (globalThis.preparedKnexes ??= []).push(opened);",
    `  const instance = real({ client: "better-sqlite3", connection: { filename: ${JSON.stringify(filename)} }, useNullAsDefault: true, migrations: config.migrations });`,
    "  const destroy = async () => { opened.destroyed += 1; return instance.destroy(); };",
    "  return new Proxy(instance, { get: (target, property) => (property === \"destroy\" ? destroy : Reflect.get(target, property)) });",
    "};",
    ""
  ].join("\n"));
  return { appRoot, filename };
}

async function withCwd(directory, callback) {
  const previous = process.cwd();
  process.chdir(directory);
  try {
    return await callback();
  } finally {
    process.chdir(previous);
  }
}

test("prepareDatabaseFromApp migrates the app's and its packages' migrations on the database its environment names, seeds it, and closes its Knex", async (context) => {
  const { appRoot, filename } = await appWithMigrations(context);
  globalThis.preparedKnexes = [];
  const environment = { DB_HOST: "db.local", DB_NAME: "catalogue", DB_USER: "catalogue_user", DB_PASSWORD: "secret" };
  const seeded = [];
  const result = await withCwd(appRoot, () => prepareDatabaseFromApp({
    client: "mysql2",
    appRoot,
    environment,
    async seed({ knex, appRoot: seedRoot, environment: seedEnvironment }) {
      seeded.push({ appRoot: seedRoot, environment: seedEnvironment });
      await knex("books").insert({ title: "Seeded" });
    }
  }));

  assert.deepEqual(result, { batch: 1, migrations: ["20260101000000_shelves.cjs", "20260102000000_books.cjs"], seeded: true });
  assert.deepEqual(seeded, [{ appRoot, environment }]);
  assert.equal(globalThis.preparedKnexes.length, 1);
  const [{ config, destroyed }] = globalThis.preparedKnexes;
  assert.equal(destroyed, 1, "the Knex is destroyed once the setup ends");
  assert.equal(config.client, "mysql2");
  assert.deepEqual({ host: config.connection.host, database: config.connection.database, user: config.connection.user },
    { host: "db.local", database: "catalogue", user: "catalogue_user" });

  const knex = knexFactory({ client: "better-sqlite3", connection: { filename }, useNullAsDefault: true });
  try {
    assert.deepEqual(await knex("knex_migrations").orderBy("id").pluck("name"),
      ["20260101000000_shelves.cjs", "20260102000000_books.cjs"]);
    assert.deepEqual(await knex("books").pluck("title"), ["Seeded"]);
  } finally {
    await knex.destroy();
  }
});

test("prepareDatabaseFromApp closes its Knex when the seed fails, and the seed's rows are rolled back", async (context) => {
  const { appRoot, filename } = await appWithMigrations(context);
  globalThis.preparedKnexes = [];
  const environment = { DB_NAME: "catalogue", DB_USER: "catalogue_user" };
  await assert.rejects(withCwd(appRoot, () => prepareDatabaseFromApp({
    client: "pg",
    appRoot,
    environment,
    async seed({ knex }) {
      await knex("books").insert({ title: "Half seeded" });
      throw new Error("seed failed");
    }
  })), { message: "seed failed" });
  assert.deepEqual(globalThis.preparedKnexes.map(({ config, destroyed }) => [config.client, destroyed]), [["pg", 1]]);
  const knex = knexFactory({ client: "better-sqlite3", connection: { filename }, useNullAsDefault: true });
  try {
    assert.deepEqual(await knex("books").pluck("title"), []);
  } finally {
    await knex.destroy();
  }
});
