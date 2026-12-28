import assert from "node:assert/strict";
import test from "node:test";
import { defineTableResource } from "@jskit-ai/resource-core/shared/tableResource";
import { createPackageTestKnex } from "@jskit-ai/database-runtime/server/testDatabases";
import { createTestResourceRuntime } from "../src/test/index.js";

// Values a handle writes on MySQL or MariaDB: timestamps a job sets itself, with milliseconds, on a table that stores
// whole seconds. (A patch's onlyIf with no changes, compared in SQL, is resourceRuntime.test.js's, on every database.)

const WORKSPACE = Object.freeze({ workspace: { id: "1" } });

const eventResource = defineTableResource({
  name: "events",
  tableName: "events",
  ownership: "workspace",
  defaultSort: ["id"],
  schema: {
    id: { type: "id", primary: true },
    workspaceId: { type: "id", nullable: true, storage: { column: "workspace_id" } },
    title: { type: "string", required: true },
    createdAt: { type: "dateTime", temporalPrecision: 0, readOnly: true, storage: { column: "created_at" } },
    updatedAt: { type: "dateTime", temporalPrecision: 0, readOnly: true, storage: { column: "updated_at" } }
  }
});

/** A lettered copy of TEST_DB_NAME the test claims (createPackageTestKnex() on MySQL), with one events table storing whole seconds, dropped after it. */
async function ownDatabase(context) {
  const knex = await createPackageTestKnex(context, { environment: { ...process.env, DB_CLIENT: "mysql2" } });
  await knex.schema.createTable("events", (table) => {
    table.increments("id");
    table.integer("workspace_id").nullable();
    table.string("title").notNullable();
    table.datetime("created_at", { precision: 0 }).notNullable();
    table.datetime("updated_at", { precision: 0 }).notNullable();
  });
  const runtime = await createTestResourceRuntime({ knex });
  const { events } = await runtime.own("events.feature", [eventResource]);
  const job = runtime.declareSystemScope("events.feature", "import past events")("import the events");
  return { knex, events, job };
}

// The stored timestamps of a row, as UTC text.
async function storedTimes(knex, id) {
  const row = await knex("events").where({ id }).first("created_at", "updated_at");
  return [row.created_at.toISOString(), row.updated_at.toISOString()];
}

test("a job's own timestamps with milliseconds are stored to the whole second on a temporalPrecision 0 table", async (t) => {
  const { knex, events, job } = await ownDatabase(t);
  const options = { context: job };
  // A job's Date#toISOString(): its milliseconds are cut, as the handle cuts its own stamps, never rounded up.
  const created = await events.create(
    { workspaceId: "1", title: "imported", createdAt: "2026-01-02T03:04:05.956Z", updatedAt: "2026-01-02T03:04:06.250Z" },
    options
  );
  assert.deepEqual(await storedTimes(knex, created.id), ["2026-01-02T03:04:05.000Z", "2026-01-02T03:04:06.000Z"]);
  await events.patch(created.id, { title: "renamed", updatedAt: "2026-02-03T04:05:06.999Z" }, options);
  assert.deepEqual(await storedTimes(knex, created.id), ["2026-01-02T03:04:05.000Z", "2026-02-03T04:05:06.000Z"]);

  const ids = await events.createMany([
    { workspaceId: "1", title: "a", createdAt: "2026-03-04T05:06:07.123Z", updatedAt: "2026-03-04T05:06:07.123Z" },
    { workspaceId: "1", title: "b", createdAt: "2026-03-04T05:06:08.987Z", updatedAt: "2026-03-04T05:06:08.987Z" }
  ], { ...options, returning: "ids" });
  assert.deepEqual(await storedTimes(knex, ids[1]), ["2026-03-04T05:06:08.000Z", "2026-03-04T05:06:08.000Z"]);
  await events.patchMany([{ id: ids[0], updatedAt: "2026-04-05T06:07:08.765Z" }], options);
  assert.deepEqual(await storedTimes(knex, ids[0]), ["2026-03-04T05:06:07.000Z", "2026-04-05T06:07:08.000Z"]);
  await events.patchWhere({ id: ids[1] }, { updatedAt: "2026-05-06T07:08:09.5Z" }, options);
  assert.deepEqual(await storedTimes(knex, ids[1]), ["2026-03-04T05:06:08.000Z", "2026-05-06T07:08:09.000Z"]);

  // A request's timestamps are the handle's, from the clock, cut to the whole second too.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-06-07T08:09:10.987Z") });
  const requested = await events.create({ workspaceId: "1", title: "asked" }, { context: WORKSPACE });
  assert.deepEqual(await storedTimes(knex, requested.id), ["2026-06-07T08:09:10.000Z", "2026-06-07T08:09:10.000Z"]);
});
