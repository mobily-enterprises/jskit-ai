import assert from "node:assert/strict";
import test from "node:test";
import knexLib from "knex";
import { defineTableResource } from "@jskit-ai/resource-core/shared/tableResource";
import { createStandaloneResources } from "../src/server/index.js";

const notes = () => defineTableResource({ name: "notes", tableName: "notes", ownership: "public", schema: { title: { type: "string" } } });

// Once the resources are set up on SQLite, the Knex client answers as PostgreSQL would and records the statements a
// handle's changeHorizon() sends, so the scope the handle reads with shows without a PostgreSQL server.
function answerAsPostgres(knex) {
  const statements = [];
  knex.client.config.client = "pg";
  knex.client.raw = async (sql) => {
    statements.push(sql);
    if (sql.includes("pg_locks")) return { rows: [{ xids: [] }] };
    return { rows: [{ horizon: "42" }] };
  };
  return statements;
}

test("createStandaloneResources gives its handles the change horizon scope it is given", async (t) => {
  const knex = knexLib({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });
  t.after(() => knex.destroy());

  const scoped = await createStandaloneResources({ knex, feature: "notes.script", owns: [notes()], changeHorizonScope: "database" });
  const statements = answerAsPostgres(knex);
  assert.equal(await scoped.resources.notes.changeHorizon({ context: {} }), "42");
  // The "database" scope leaves out other databases' transactions: it reads pg_locks, never pg_snapshot_xmin.
  assert.ok(statements.some((sql) => sql.includes("pg_locks")), statements.join("\n"));
  assert.ok(!statements.some((sql) => sql.includes("pg_snapshot_xmin")), statements.join("\n"));
});

test("createStandaloneResources without a change horizon scope keeps the server scope", async (t) => {
  const knex = knexLib({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });
  t.after(() => knex.destroy());

  const plain = await createStandaloneResources({ knex, feature: "notes.script", owns: [notes()] });
  const statements = answerAsPostgres(knex);
  assert.equal(await plain.resources.notes.changeHorizon({ context: {} }), "42");
  assert.deepEqual(statements, ["select pg_snapshot_xmin(pg_current_snapshot())::text as horizon"]);
});

test("createStandaloneResources refuses a change horizon scope that is neither server nor database", async (t) => {
  const knex = knexLib({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });
  t.after(() => knex.destroy());

  await assert.rejects(
    createStandaloneResources({ knex, feature: "notes.script", owns: [notes()], changeHorizonScope: "everywhere" }),
    { name: "TypeError", message: /changeHorizonScope must be server or database; it is "everywhere"/u }
  );
});
