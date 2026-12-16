import assert from "node:assert/strict";
import test from "node:test";
import { RestApiValidationError } from "json-rest-api";
import { defineTableResource } from "@jskit-ai/resource-core/shared/tableResource";
import { countQueries } from "@jskit-ai/database-runtime/server/testDatabases";
import { createPackageTestKnex, createTestResourceRuntime } from "../src/test/index.js";

// A handle's distinctValues() is json-rest-api's, passed through: the distinct non-null values of one stored field
// among the caller's rows, ascending, after a cursor, a page at a time. SQLite in memory, or on a DB_CLIENT=pg or
// mysql2 run a schema or database of its own (see createPackageTestKnex).

const WORKSPACE_A = Object.freeze({ context: Object.freeze({ workspace: Object.freeze({ id: "1" }) }) });
const WORKSPACE_B = Object.freeze({ context: Object.freeze({ workspace: Object.freeze({ id: "2" }) }) });

// Events whose value pages hold 2 values by default and 3 at most.
const eventResource = defineTableResource({
  name: "events",
  tableName: "events",
  ownership: "workspace",
  queryDefaultLimit: 2,
  queryMaxLimit: 3,
  schema: {
    workspaceId: { type: "id", nullable: true, storage: { column: "workspace_id" } },
    actor: { type: "string", nullable: true, search: true },
    kind: { type: "string", required: true, search: true },
    token: { type: "string", nullable: true, hidden: true }
  }
});

async function createEvents(t) {
  const knex = await createPackageTestKnex(t, { environment: process.env });
  await knex.schema.createTable("events", (table) => {
    table.increments("id");
    table.integer("workspace_id").nullable();
    table.string("actor").nullable();
    table.string("kind").notNullable();
    table.string("token").nullable();
    // The equality-bound ownership column, then the field: the index each step jumps along.
    table.index(["workspace_id", "actor"], "events_workspace_actor");
  });
  const runtime = await createTestResourceRuntime({ knex });
  const { events } = await runtime.own("events.feature", [eventResource]);
  // Workspace 2's values sit between workspace 1's, so a step that read past the scope would list them.
  await events.createMany([
    { actor: "cy", kind: "edit" },
    { actor: "ann", kind: "login" },
    { actor: "bo", kind: "edit" },
    { actor: "ann", kind: "edit" },
    { actor: "dee", kind: "login" },
    { actor: null, kind: "edit" }
  ], { ...WORKSPACE_A, returning: "none" });
  await events.createMany([{ actor: "bz", kind: "edit" }, { actor: "ann", kind: "edit" }, { actor: "zed", kind: "login" }], { ...WORKSPACE_B, returning: "none" });
  return { knex, events };
}

test("distinctValues() answers the caller's distinct values ascending, after a cursor, a page at a time, narrowed by its filters", async (t) => {
  const { events } = await createEvents(t);
  // json-rest-api's default limit, the resource's queryDefaultLimit; NULL is never listed.
  assert.deepEqual(await events.distinctValues({ field: "actor" }, WORKSPACE_A), { values: ["ann", "bo"], more: true });
  assert.deepEqual(await events.distinctValues({ field: "actor", after: "bo", limit: 3 }, WORKSPACE_A), { values: ["cy", "dee"], more: false });
  assert.deepEqual(await events.distinctValues({ field: "actor", after: "ann", limit: 1 }, WORKSPACE_A), { values: ["bo"], more: true });
  const actors = [];
  let after;
  let more = true;
  while (more) {
    const page = await events.distinctValues({ field: "actor", after, limit: 1 }, WORKSPACE_A);
    actors.push(...page.values);
    after = page.values.at(-1);
    more = page.more;
  }
  assert.deepEqual(actors, ["ann", "bo", "cy", "dee"]);
  assert.deepEqual(await events.distinctValues({ field: "actor", filters: { kind: "edit" }, limit: 3 }, WORKSPACE_A), { values: ["ann", "bo", "cy"], more: false });
  assert.deepEqual(await events.distinctValues({ field: "kind" }, WORKSPACE_A), { values: ["edit", "login"], more: false });
  assert.deepEqual(await events.distinctValues({ field: "actor", limit: 3 }, WORKSPACE_B), { values: ["ann", "bz", "zed"], more: false });
});

test("distinctValues() reads in the caller's transaction", async (t) => {
  const { events } = await createEvents(t);
  const rolledBack = new Error("roll back");
  await assert.rejects(events.withTransaction(WORKSPACE_A, async (txOptions) => {
    await events.create({ actor: "abe", kind: "edit" }, { ...txOptions, returning: "none" });
    assert.deepEqual(await events.distinctValues({ field: "actor", limit: 3 }, txOptions), { values: ["abe", "ann", "bo"], more: true });
    throw rolledBack;
  }), (error) => error === rolledBack);
  assert.deepEqual(await events.distinctValues({ field: "actor", limit: 3 }, WORKSPACE_A), { values: ["ann", "bo", "cy"], more: true });
});

test("distinctValues() surfaces json-rest-api's refusals of unknown options, unsuitable fields, a bad after and a limit outside the page limits", async (t) => {
  const { knex, events } = await createEvents(t);
  const statements = [];
  knex.on("query", ({ sql }) => statements.push(sql));
  const refused = (field, message) => (error) => error instanceof RestApiValidationError && error.code === "REST_API_VALIDATION" &&
    error.details.fields[0] === field && message.test(error.message);
  await assert.rejects(events.distinctValues({ field: "actor", sort: ["actor"] }, WORKSPACE_A), refused("sort", /Unknown distinctValues options: sort/u));
  await assert.rejects(events.distinctValues({ field: "nickname" }, WORKSPACE_A), refused("field", /'nickname' is not a field of events/u));
  await assert.rejects(events.distinctValues({ field: "token" }, WORKSPACE_A), refused("field", /'token' is not a stored field of events/u));
  await assert.rejects(events.distinctValues({ field: "actor", after: { actor: "bo" } }, WORKSPACE_A), refused("after", /after must be the last value/u));
  for (const limit of [0, 4, 1.5]) {
    await assert.rejects(events.distinctValues({ field: "actor", limit }, WORKSPACE_A), refused("limit", /limit must be an integer from 1 to 3/u), String(limit));
  }
  assert.deepEqual(statements, [], "a refused call sends nothing");
});

test("distinctValues() refuses an undefined filter value and a context with no workspace, and answers an empty list filter without a statement", async (t) => {
  const { knex, events } = await createEvents(t);
  await assert.rejects(events.distinctValues({ field: "actor", filters: { kind: undefined } }, WORKSPACE_A),
    { name: "TypeError", message: "events.distinctValues() filters.kind is undefined: pass its value, or leave the filter out." });
  await assert.rejects(events.distinctValues({ field: "actor" }, { context: {} }), /this context names no workspace/u);
  const none = await countQueries(knex, () => events.distinctValues({ field: "actor", filters: { id: [] } }, WORKSPACE_A));
  assert.deepEqual([none.result, none.count], [{ values: [], more: false }, 0]);
  // The same answer the database gives a read that matches no row.
  assert.deepEqual(await events.distinctValues({ field: "actor", filters: { id: ["999"] } }, WORKSPACE_A), none.result);
});
