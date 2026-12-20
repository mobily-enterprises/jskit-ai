import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import knexFactory from "knex";
import { prepareTestDatabases, requireDisposableDatabase, restoreTestDatabase } from "../src/server/testDatabases.js";
import { ownTestDatabase, requireRoomForOwnTestDatabase } from "./support/ownTestDatabase.js";

// Restores of a MySQL or MariaDB test database: each test restores databases of its own named after TEST_DB_NAME, a
// lettered copy of it the test claims (support/ownTestDatabase.js) and that copy's snapshot and copy, on DB_HOST,
// DB_PORT, DB_USER and DB_PASSWORD. The database user needs all privileges on `<TEST_DB_NAME>\_%`.*.
//
// Restores of one database at once, as two `jskit test --databases` runs of one tree make, or a run and a file, or a
// restore whose process died while the server still ran its statement: each ends, one after the other, and leaves the
// database as the snapshot. The tables reference each other, as a template and its current version do, since two DROP
// TABLEs of such tables at once never end on MariaDB from 10.6.18 (MDEV-36129).

const MIGRATION = `exports.up = async (knex) => {
  await knex.schema.createTable("templates", (table) => {
    table.increments("id");
    table.string("name", 190).notNullable();
    table.integer("current_version_id").unsigned().nullable();
  });
  await knex.schema.createTable("template_versions", (table) => {
    table.increments("id");
    table.integer("template_id").unsigned().notNullable().references("id").inTable("templates").onDelete("CASCADE");
    table.text("body").notNullable();
  });
  await knex.schema.alterTable("templates", (table) => {
    table.foreign("current_version_id").references("id").inTable("template_versions").onDelete("SET NULL");
  });
  const [id] = await knex("templates").insert({ name: "first" });
  const [versionId] = await knex("template_versions").insert({ template_id: id, body: "first" });
  await knex("templates").where({ id }).update({ current_version_id: versionId });
};
exports.down = () => {};
`;

function serverConnection() {
  return { host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 3306, user: process.env.DB_USER,
    password: process.env.DB_PASSWORD };
}

/**
 * A test database of the test's own, prepared from `migration` with one numbered copy, dropped after the test. With
 * `pool`, the restores' connections are made with it (a pool's afterCreate sees each one).
 */
async function preparedCopy(context, { migration = MIGRATION, pool } = {}) {
  const admin = knexFactory({ client: "mysql2", connection: { ...serverConnection(), multipleStatements: true }, pool: { min: 0, max: 1 } });
  let appRoot;
  // Its snapshot and copy go before the claimed copy itself.
  const base = await ownTestDatabase(context, async (name) => {
    try {
      for (const database of name ? [`${name}_0`, `${name}_1`] : []) await admin.raw("DROP DATABASE IF EXISTS ??", [database]);
    } finally {
      await admin.destroy();
      if (appRoot) await rm(appRoot, { recursive: true, force: true });
    }
  });
  appRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-restores-"));
  await mkdir(path.join(appRoot, "migrations"));
  await writeFile(path.join(appRoot, "migrations", "20261101000000_restored.cjs"), migration);
  const knexConfig = { client: "mysql2", connection: serverConnection(),
    migrations: { directory: path.join(appRoot, "migrations"), tableName: "knex_migrations" }, ...(pool ? { pool } : {}) };
  const { databases, snapshot } = await prepareTestDatabases({ knexConfig, environment: { APP_ENV: "test", TEST_DB_NAME: base },
    count: 2, appRoot });
  return { knexConfig, admin, copy: databases[1], snapshot };
}

/**
 * A file's writes to both tables of `copy`, each row's key pointing at the other table's, and to each table's row of
 * the snapshot's, so a restore copies both tables back rather than only deleting the rows added.
 */
async function write(admin, copy) {
  // MariaDB's sequence tables (seq_1_to_500) are read in the session's database.
  await admin.raw(`USE ??; SET FOREIGN_KEY_CHECKS = 0;
    INSERT INTO templates (name, current_version_id) SELECT CONCAT('template ', seq), seq FROM seq_1_to_500;
    INSERT INTO template_versions (template_id, body) SELECT seq, REPEAT('body ', 40) FROM seq_1_to_500;
    UPDATE templates SET name = 'changed' WHERE id = 1;
    UPDATE template_versions SET body = 'changed' WHERE id = 1;
    SET FOREIGN_KEY_CHECKS = 1`, [copy]);
}

test("a test's own database is a lettered copy of TEST_DB_NAME it claims, a test database name for any TEST_DB_NAME of up to 46 characters; a longer one is refused, naming the limit", async (context) => {
  const name = await ownTestDatabase(context, async () => {});
  const testDatabase = process.env.TEST_DB_NAME.trim();
  assert.match(name, new RegExp(`^${testDatabase}_[a-z]$`, "u"));
  assert.equal(requireDisposableDatabase({ APP_ENV: "test", TEST_DB_NAME: name }, "TEST_DB_NAME", 16), name);
  // Whatever TEST_DB_NAME's length: a test database name is at most 48 characters, and a lettered copy adds 2.
  const longest = `${"t".repeat(44)}_x`;
  assert.equal(requireRoomForOwnTestDatabase({ TEST_DB_NAME: longest }), longest);
  assert.equal(requireDisposableDatabase({ APP_ENV: "test", TEST_DB_NAME: `${longest}_z` }, "TEST_DB_NAME", 16), `${longest}_z`);
  assert.throws(() => requireRoomForOwnTestDatabase({ TEST_DB_NAME: `${longest}7` }), {
    message: `This test prepares a test database of its own, a lettered copy of ${longest}7 (${longest}7_a), and a test ` +
      `database name is at most 48 characters: TEST_DB_NAME must be at most 46 characters for it, and ${longest}7 is 47.`
  });
  // A file of a `jskit test --databases` run claims the run's designated database's copies, as a package data test does.
  assert.equal(requireRoomForOwnTestDatabase({ TEST_DB_NAME: `${longest}_15`, JSKIT_DESIGNATED_TEST_DB_NAME: longest }), longest);
});

test("four restores of one test database at once each end, one after the other, and leave it the snapshot", { timeout: 120_000 }, async (context) => {
  const { knexConfig, admin, copy, snapshot } = await preparedCopy(context);
  for (let round = 1; round <= 10; round += 1) {
    await write(admin, copy);
    const restores = await Promise.allSettled([1, 2, 3, 4].map(() => restoreTestDatabase(knexConfig, copy, snapshot, 4)));
    assert.deepEqual(restores.map(({ status, reason }) => (status === "fulfilled" ? "restored" : reason.code || reason.message)),
      ["restored", "restored", "restored", "restored"], `round ${round}`);
    // The first replaced both tables; each later one found nothing to replace.
    assert.deepEqual(restores.map(({ value }) => value.length).sort(), [0, 0, 0, 2], `round ${round}`);
    assert.deepEqual(await restoreTestDatabase(knexConfig, copy, snapshot), [], `round ${round}: the copy is the snapshot`);
    const [[{ foreignKeys }]] = await admin.raw("SELECT COUNT(*) AS foreignKeys FROM information_schema.REFERENTIAL_CONSTRAINTS " +
      "WHERE CONSTRAINT_SCHEMA = ?", [copy]);
    assert.equal(Number(foreignKeys), 2, `round ${round}: both foreign keys hold`);
  }
});

// Items, keyed by an auto-increment id, filled by the migration; tags, keyed by a code.
const ITEMS = `exports.up = async (knex) => {
  await knex.schema.createTable("items", (table) => {
    table.increments("id");
    table.string("name", 190).notNullable().unique();
  });
  await knex.schema.createTable("tags", (table) => {
    table.string("code", 40).primary();
    table.string("label", 190).notNullable();
  });
  await knex("items").insert([{ name: "one" }, { name: "two" }, { name: "three" }]);
  await knex("tags").insert({ code: "a", label: "A" });
};
exports.down = () => {};
`;

/**
 * A pool whose connections pass each statement they send to `record(sql, session)`: its SQL, bindings left out, and
 * the number of the connection that sent it.
 */
function recordingPool(record) {
  let sessions = 0;
  return {
    afterCreate(connection, done) {
      const session = ++sessions;
      const query = connection.query;
      connection.query = function recorded(sql, ...rest) {
        record(typeof sql === "string" ? sql : sql.sql, session);
        return query.call(this, sql, ...rest);
      };
      done(null, connection);
    }
  };
}

test("a restore deletes the rows a file added to a table keyed by an auto-increment id, and copies a table back only when that leaves it differing", { timeout: 120_000 }, async (context) => {
  const statements = [];
  const { knexConfig, admin, copy, snapshot } = await preparedCopy(context, { migration: ITEMS,
    pool: recordingPool((sql) => statements.push(sql)) });
  const restore = async () => {
    statements.length = 0;
    return restoreTestDatabase(knexConfig, copy, snapshot);
  };
  const copied = (table) => statements.filter((sql) => sql === `DROP TABLE \`${table}\`` || sql.startsWith(`INSERT INTO \`${table}\``));
  const rows = async () => (await admin.raw("SELECT id, name FROM ??.items ORDER BY id", [copy]))[0].map(({ id, name }) => `${id} ${name}`);
  const add = (name) => admin.raw("INSERT INTO ??.items (name) VALUES (?)", [copy, name]);

  // Rows added: deleted from the snapshot's counter on, the counter put back, and the table is the snapshot's.
  await add("four");
  await add("five");
  assert.deepEqual(await restore(), ["items"]);
  assert.deepEqual(copied("items"), [], statements.join("\n"));
  assert.deepEqual(await rows(), ["1 one", "2 two", "3 three"]);
  assert.deepEqual(await restore(), [], "the copy is the snapshot");
  await add("four");
  assert.deepEqual(await rows(), ["1 one", "2 two", "3 three", "4 four"], "the next row takes the snapshot's next id");

  // Only the counter moved: a row added and deleted.
  await admin.raw("DELETE FROM ??.items WHERE id = 4", [copy]);
  assert.deepEqual(await restore(), ["items"]);
  assert.deepEqual(copied("items"), [], statements.join("\n"));
  assert.deepEqual(await restore(), []);

  // A row of the snapshot's changed as well: the table differs once the added rows are gone, and is copied back.
  await admin.raw("UPDATE ??.items SET name = 'TWO' WHERE id = 2", [copy]);
  await add("four");
  assert.deepEqual(await restore(), ["items"]);
  assert.equal(copied("items").length, 2, statements.join("\n"));
  assert.deepEqual(await rows(), ["1 one", "2 two", "3 three"]);
  assert.deepEqual(await restore(), []);

  // A table keyed by anything else is copied back.
  await admin.raw("INSERT INTO ??.tags (code, label) VALUES ('b', 'B')", [copy]);
  assert.deepEqual(await restore(), ["tags"]);
  assert.equal(copied("tags").length, 2, statements.join("\n"));
  assert.deepEqual((await admin.raw("SELECT code FROM ??.tags", [copy]))[0].map(({ code }) => code), ["a"]);
  assert.deepEqual(await restore(), []);
});

test("a restore copies a table back on connections without unique checks, and the table keeps its unique index", { timeout: 120_000 }, async (context) => {
  const sessions = new Map();
  const { knexConfig, admin, copy, snapshot } = await preparedCopy(context, { migration: ITEMS,
    pool: recordingPool((sql, session) => sessions.set(session, [...(sessions.get(session) ?? []), sql])) });
  await admin.raw("UPDATE ??.items SET name = 'TWO' WHERE id = 2", [copy]);
  sessions.clear();
  assert.deepEqual(await restoreTestDatabase(knexConfig, copy, snapshot), ["items"]);
  // The connection that copied the rows back set its session first.
  const fills = [...sessions.values()].filter((sent) => sent.some((sql) => sql.startsWith("INSERT INTO `items`")));
  assert.equal(fills.length, 1, JSON.stringify([...sessions.values()]));
  assert.match(fills[0][0], /\bFOREIGN_KEY_CHECKS = 0, UNIQUE_CHECKS = 0$/u, fills[0].join("\n"));
  assert.deepEqual((await admin.raw("SELECT id, name FROM ??.items ORDER BY id", [copy]))[0].map(({ id, name }) => `${id} ${name}`),
    ["1 one", "2 two", "3 three"]);
  assert.deepEqual(await restoreTestDatabase(knexConfig, copy, snapshot), [], "the copy is the snapshot");
  await assert.rejects(admin.raw("INSERT INTO ??.items (name) VALUES ('one')", [copy]), { code: "ER_DUP_ENTRY" });
});
