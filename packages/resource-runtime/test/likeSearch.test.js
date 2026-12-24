import assert from "node:assert/strict";
import test from "node:test";
import { defineTableResource } from "@jskit-ai/resource-core/shared/tableResource";
import { createPackageTestKnex, createTestResourceRuntime } from "../src/test/index.js";

// A `like` search filter finds the rows containing its value whatever their case, on every database: a filter on one
// field (actualField), a field's own `search` record, and a oneOf filter whose value splitBy cuts into terms (any term
// matching, or every term with matchAll). `%`, `_` and `\` match only themselves and a null matches NULL. The columns
// are made to compare case-sensitively first, as PostgreSQL's LIKE does (SQLite's case_sensitive_like, a utf8mb4_bin
// column on MySQL and MariaDB), so the run's database shows what a PostgreSQL one would.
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

const swatches = defineTableResource({
  name: "swatches",
  tableName: "swatches",
  ownership: "public",
  schema: {
    label: { type: "string", nullable: true, max: 255, search: { filterOperator: "like" } },
    code: { type: "string", required: true, max: 255 }
  },
  searchSchema: {
    labelLike: { type: "string", nullable: true, actualField: "label", filterOperator: "like" },
    anyText: { type: "string", oneOf: ["label", "code"], filterOperator: "like", splitBy: " " },
    allText: { type: "string", oneOf: ["label", "code"], filterOperator: "like", splitBy: " ", matchAll: true }
  }
});

const ROWS = Object.freeze([
  { label: "Red Paint", code: "RP-100" },
  { label: "red primer", code: "rp_200" },
  { label: "Blue Paint", code: "BP-100" }
]);

async function caseSensitiveTable(t, resource, { rows, nullable = [] }) {
  const knex = await createPackageTestKnex(t, { environment: process.env });
  const runtime = await createTestResourceRuntime({ knex, createTables: true });
  const handle = (await runtime.own(`${resource.name}.feature`, [resource]))[resource.name];
  const client = knex.client.config.client;
  if (client === "better-sqlite3") {
    assert.equal(knex.client.pool.max, 1, "SQLite in memory runs on one connection, which the pragma holds for");
    await knex.raw("PRAGMA case_sensitive_like = ON");
  } else if (client === "mysql2") {
    for (const column of ["label", "code"]) {
      const nulls = nullable.includes(column) ? "NULL" : "NOT NULL";
      await knex.raw(`ALTER TABLE ?? MODIFY ?? VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin ${nulls}`, [resource.tableName, column]);
    }
  }
  await handle.createMany(rows, { ...SYSTEM, returning: "none" });
  const [{ count }] = await knex(resource.tableName).whereRaw("?? like ?", ["label", "red%"]).count({ count: "*" });
  assert.equal(Number(count), 1, `on ${client} a plain LIKE now tells "red" from "Red", as PostgreSQL's does`);
  return handle;
}

const tagsTable = (t) => caseSensitiveTable(t, tags, { rows: ROWS });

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

test("a oneOf like filter splits its value into terms, any or every one matching a field; %, \\ and null match as written", async (t) => {
  const handle = await caseSensitiveTable(t, swatches, {
    nullable: ["label"],
    rows: [
      ...ROWS,
      { label: "50% off", code: "PCT-1" },
      { label: "back\\slash", code: "BS-1" },
      { label: null, code: "NL-1" }
    ]
  });
  assert.deepEqual(await labels(handle, { anyText: "red BP" }), ["Blue Paint", "Red Paint", "red primer"],
    "each term matches in any of the fields, and a row matching any term is answered");
  assert.deepEqual(await labels(handle, { allText: "paint BP" }), ["Blue Paint"], "with matchAll a row must match every term");
  assert.deepEqual(await labels(handle, { allText: "RED rp" }), ["Red Paint", "red primer"]);
  assert.deepEqual(await labels(handle, { label: "%" }), ["50% off"], "a percent sign is no wildcard");
  assert.deepEqual(await labels(handle, { label: "\\" }), ["back\\slash"], "a backslash matches only a backslash");
  assert.deepEqual(await labels(handle, { labelLike: null }), [null], "a null matches only the rows with no label");
});
