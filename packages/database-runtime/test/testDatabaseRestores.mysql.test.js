import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import knexFactory from "knex";
import { prepareTestDatabases, requireTestDatabase, restoreTestDatabase } from "../src/server/testDatabases.js";

// Restores of one MySQL or MariaDB test database at once, as two `jskit test --databases` runs of one tree make, or a
// run and a file, or a restore whose process died while the server still ran its statement: each ends, one after the
// other, and leaves the database as the snapshot. The tables reference each other, as a template and its current
// version do, since two DROP TABLEs of such tables at once never end on MariaDB from 10.6.18 (MDEV-36129). Each test
// restores databases of its own named after TEST_DB_NAME, on DB_HOST, DB_PORT, DB_USER and DB_PASSWORD.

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
};
exports.down = () => {};
`;

function serverConnection() {
  return { host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 3306, user: process.env.DB_USER,
    password: process.env.DB_PASSWORD };
}

/** A test database of the test's own, prepared from MIGRATION with one numbered copy, dropped after the test. */
async function preparedCopy(context) {
  const base = `${requireTestDatabase(process.env)}_r${randomBytes(2).toString("hex")}`;
  const appRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-restores-"));
  await mkdir(path.join(appRoot, "migrations"));
  await writeFile(path.join(appRoot, "migrations", "20261101000000_templates.cjs"), MIGRATION);
  const knexConfig = { client: "mysql2", connection: serverConnection(),
    migrations: { directory: path.join(appRoot, "migrations"), tableName: "knex_migrations" } };
  const admin = knexFactory({ client: "mysql2", connection: { ...serverConnection(), multipleStatements: true }, pool: { min: 0, max: 1 } });
  context.after(async () => {
    try {
      for (const database of [base, `${base}_0`, `${base}_1`]) await admin.raw("DROP DATABASE IF EXISTS ??", [database]);
    } finally {
      await admin.destroy();
      await rm(appRoot, { recursive: true, force: true });
    }
  });
  const { databases, snapshot } = await prepareTestDatabases({ knexConfig, environment: { APP_ENV: "test", TEST_DB_NAME: base },
    count: 2, appRoot });
  return { knexConfig, admin, copy: databases[1], snapshot };
}

/** A file's writes to both tables of `copy`, each row's key pointing at the other table's. */
async function write(admin, copy) {
  // MariaDB's sequence tables (seq_1_to_500) are read in the session's database.
  await admin.raw(`USE ??; SET FOREIGN_KEY_CHECKS = 0;
    INSERT INTO templates (name, current_version_id) SELECT CONCAT('template ', seq), seq FROM seq_1_to_500;
    INSERT INTO template_versions (template_id, body) SELECT seq, REPEAT('body ', 40) FROM seq_1_to_500;
    SET FOREIGN_KEY_CHECKS = 1`, [copy]);
}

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
