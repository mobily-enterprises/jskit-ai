import assert from "node:assert/strict";
import test from "node:test";
import { defineTableResource } from "@jskit-ai/resource-core/shared/tableResource";
import { createPackageTestKnex, createTestResourceRuntime } from "../src/test/index.js";

// A `like` search filter finds the rows containing its value whatever their case, on every database: a filter on one
// field (actualField) and a field's own `search` record as well as a oneOf filter. The columns are made to compare
// case-sensitively first, as PostgreSQL's LIKE does (SQLite's case_sensitive_like, a utf8mb4_bin column on MySQL and
// MariaDB), so the run's database shows what a PostgreSQL one would.
const SYSTEM = Object.freeze({ context: Object.freeze({}) });
const tags = defineTableResource({
  name: "tags",
  tableName: "tags",
  ownership: "public",
  schema: {
    label: { type: "string", required: true, max: 255, search: { filterOperator: "like" } },
    code: { type: "string", required: true, max: 255 }
  },
  searchSchema: {
    codeLike: { type: "string", actualField: "code", filterOperator: "like" }
  }
});

async function tagsTable(t) {
  const knex = await createPackageTestKnex(t, { environment: process.env });
  const runtime = await createTestResourceRuntime({ knex, createTables: true });
  const handles = await runtime.own("tags.feature", [tags]);
  const client = knex.client.config.client;
  if (client === "better-sqlite3") {
    assert.equal(knex.client.pool.max, 1, "SQLite in memory runs on one connection, which the pragma holds for");
    await knex.raw("PRAGMA case_sensitive_like = ON");
  } else if (client === "mysql2") {
    for (const column of ["label", "code"]) {
      await knex.raw("ALTER TABLE ?? MODIFY ?? VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL", ["tags", column]);
    }
  }
  await handles.tags.createMany([
    { label: "Red Paint", code: "RP-100" },
    { label: "red primer", code: "rp_200" },
    { label: "Blue Paint", code: "BP-100" }
  ], { ...SYSTEM, returning: "none" });
  const [{ count }] = await knex("tags").whereRaw("?? like ?", ["label", "red%"]).count({ count: "*" });
  assert.equal(Number(count), 1, `on ${client} a plain LIKE now tells "red" from "Red", as PostgreSQL's does`);
  return handles.tags;
}

const labels = async (handle, filters) => (await handle.queryAll({ filters }, SYSTEM)).map(({ label }) => label).sort();

test("a like filter on one field and a field's own like search match whatever the case, and match % and _ as written", async (t) => {
  const handle = await tagsTable(t);
  assert.deepEqual(await labels(handle, { label: "RED" }), ["Red Paint", "red primer"]);
  assert.deepEqual(await labels(handle, { label: "paint" }), ["Blue Paint", "Red Paint"]);
  assert.deepEqual(await labels(handle, { codeLike: "rp-" }), ["Red Paint"]);
  assert.deepEqual(await labels(handle, { codeLike: "RP_2" }), ["red primer"]);
  assert.deepEqual(await labels(handle, { codeLike: "P_1" }), [], "an underscore is no wildcard");
  assert.deepEqual(await labels(handle, { label: "red", codeLike: "BP" }), [], "it narrows with the read's other filters");
});
