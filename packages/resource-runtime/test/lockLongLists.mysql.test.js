import assert from "node:assert/strict";
import test from "node:test";
import { defineTableResource } from "@jskit-ai/resource-core/shared/tableResource";
import { createTestResourceRuntime } from "../src/test/index.js";
import { ownMysqlDatabase } from "./support/mysqlDatabase.js";

// A lock of a thousand rows on MariaDB holds those rows alone. InnoDB holds every row a locking read examines until the
// transaction ends, so each of the lock's reads names its rows through a key: the links a lock's include reads go
// through the primary key (left to choose, the optimizer scans a table that the list names much of, and holds every
// owner's rows), and a list filter of 1,000 values or more stays a list (MariaDB turns one that long into a join, which
// reads a key's leading columns and holds every row they match, every revision of the listed records below). MySQL 8.4
// reads a list that names this large a share of a table through its whole primary key, and holds every row, as
// json-rest-api's scoped-reads guide says, so the lockWhere case below asserts MariaDB's holding set and skips, naming
// why, on a MySQL server (CI's mysql2 runs use MariaDB 11.4). Workspace 1 and workspace 2 each have 1,200 records with
// revisions 1 to 4 and a current one (10 for an even record, 11 for an odd one), and 1,200 tasks, each naming a stage
// of its own; each test makes only the tables it locks.

const RECORDS = 1200;
const WORKSPACE = Object.freeze({ context: Object.freeze({ workspace: Object.freeze({ id: "1" }) }) });
const currentOf = (record) => (record % 2 === 0 ? 10 : 11);

const workspaceId = { type: "id", nullable: true, storage: { column: "workspace_id" } };
const revisionResource = defineTableResource({
  name: "revisions",
  tableName: "revisions",
  ownership: "workspace",
  searchSchema: {
    recordIds: { type: "array", actualField: "recordId", filterOperator: "in" },
    numbers: { type: "array", actualField: "number", filterOperator: "in" }
  },
  schema: {
    workspaceId,
    recordId: { type: "integer", required: true, storage: { column: "record_id" } },
    number: { type: "integer", required: true },
    name: { type: "string", required: true }
  }
});
const stageResource = defineTableResource({
  name: "stages",
  tableName: "stages",
  ownership: "workspace",
  schema: { workspaceId, name: { type: "string", required: true } }
});
const taskResource = defineTableResource({
  name: "tasks",
  tableName: "tasks",
  ownership: "workspace",
  schema: {
    workspaceId,
    stageId: { type: "id", nullable: true, belongsTo: "stages", as: "stage", storage: { column: "stage_id" } },
    name: { type: "string", required: true }
  }
});

// The test's own database with the tables `owned` names ("revisions", or "stages" and "tasks") and their rows, inserted
// in one transaction: a commit per statement made filling them the slowest part of each test on a loaded server.
async function database(t, owned) {
  const knex = await ownMysqlDatabase(t);
  const rows = {};
  if (owned === "revisions") {
    await knex.schema.createTable("revisions", (table) => {
      table.increments("id");
      table.integer("workspace_id").nullable();
      table.integer("record_id").notNullable();
      table.integer("number").notNullable();
      table.string("name").notNullable();
      table.unique(["workspace_id", "record_id", "number"], { indexName: "revisions_current" });
    });
    rows.revisions = [];
    for (let record = 1; record <= RECORDS; record++) {
      for (const workspace of [1, 2]) {
        for (const number of [1, 2, 3, 4, currentOf(record)]) {
          rows.revisions.push({ workspace_id: workspace, record_id: record, number, name: `R${record}.${number}` });
        }
      }
    }
  } else {
    await knex.schema.createTable("stages", (table) => {
      table.increments("id");
      table.integer("workspace_id").nullable().index();
      table.string("name").notNullable();
    });
    await knex.schema.createTable("tasks", (table) => {
      table.increments("id");
      table.integer("workspace_id").nullable().index();
      table.integer("stage_id").nullable();
      table.string("name").notNullable();
    });
    rows.stages = [];
    for (let record = 1; record <= RECORDS; record++) {
      for (const workspace of [1, 2]) rows.stages.push({ workspace_id: workspace, name: `S${record}` });
    }
  }
  await knex.transaction(async (trx) => {
    for (const [tableName, tableRows] of Object.entries(rows)) {
      for (let start = 0; start < tableRows.length; start += 500) {
        await trx(tableName).insert(tableRows.slice(start, start + 500));
      }
    }
    if (rows.stages) {
      await trx.raw("INSERT INTO tasks (workspace_id, stage_id, name) SELECT workspace_id, id, concat('T', name) FROM stages ORDER BY id");
    }
  });
  await knex.raw(`ANALYZE TABLE ${rows.stages ? "stages, tasks" : "revisions"}`);
  const runtime = await createTestResourceRuntime({ knex });
  const handles = await runtime.own("history.feature", rows.stages ? [stageResource, taskResource] : [revisionResource]);
  const idOf = async (tableName, where) => String((await knex(tableName).where(where).first("id")).id);
  return { knex, ...handles, idOf };
}

/**
 * Whether another transaction can delete the row (a delete takes every index entry of it, as a lock read through a
 * secondary index holds the entry) without waiting. It never commits. MariaDB answers a held row at once (a lock wait
 * timeout of 0); MySQL, whose least is 1 s, takes the 0 as 1 and waits that second.
 */
async function free(knex, tableName, id) {
  const rolledBack = new Error("rolled back");
  try {
    await knex.transaction(async (probe) => {
      await probe.raw("SET SESSION innodb_lock_wait_timeout = 0");
      await probe(tableName).where({ id }).delete();
      throw rolledBack;
    });
  } catch (error) {
    if (error === rolledBack) {
      return true;
    }
    if (/^ER_LOCK_(NOWAIT|WAIT_TIMEOUT)$/u.test(error?.code ?? "")) {
      return false;
    }
    throw error;
  }
  throw new Error("The probe committed.");
}

// 1,000 records' current revisions; and 1,200 records' revisions numbered 10, the even records' current ones, as
// lockWhere locks 1,000 rows at most.
test("lockWhere of 1,000 and 1,200 records' current revisions, the records given as numbers, holds those revisions alone", async (t) => {
  const { knex, revisions, idOf } = await database(t, "revisions");
  const [[{ version }]] = await knex.raw("SELECT VERSION() AS version");
  if (!/mariadb/iu.test(String(version))) {
    t.skip(`MySQL ${version} reads a list this long through its whole primary key and holds every row; the holding set asserted here is MariaDB's`);
    return;
  }
  for (const { count, numbers, matched } of [{ count: 1000, numbers: [10, 11], matched: 1000 }, { count: 1200, numbers: [10], matched: 600 }]) {
    const recordIds = Array.from({ length: count }, (_, index) => index + 1);
    const revision = (record, number, workspace = 1) => idOf("revisions", { workspace_id: workspace, record_id: record, number });
    const rows = {
      current: await revision(6, 10),
      lastCurrent: await revision(count, 10),
      past: await revision(6, 1),
      lastPast: await revision(count, 2),
      unlisted: count < RECORDS ? await revision(1100, 10) : await revision(5, 11),
      otherWorkspace: await revision(6, 10, 2)
    };
    const held = await revisions.withTransaction(WORKSPACE, async (tx) => {
      const locked = await revisions.lockWhere({ recordIds, numbers }, { ...tx, fields: ["name"] });
      assert.equal(locked.length, matched);
      const answer = {};
      for (const [row, id] of Object.entries(rows)) {
        answer[row] = !(await free(knex, "revisions", id));
      }
      return answer;
    });
    assert.deepEqual(held, { current: true, lastCurrent: true, past: false, lastPast: false, unlisted: false, otherWorkspace: false }, `${count} records`);
  }
});

test("a lock of 1,000 tasks with their stages reads the tasks' links through the primary key, holding those tasks and stages alone", async (t) => {
  const { knex, tasks, idOf } = await database(t, "tasks");
  const ids = (await knex("tasks").where({ workspace_id: 1 }).orderBy("id").limit(1000).pluck("id")).map(String);
  const rows = {
    task: ids[3],
    unlistedTask: await idOf("tasks", { workspace_id: 1, name: `TS${RECORDS}` }),
    otherWorkspaceTask: await idOf("tasks", { workspace_id: 2, name: "TS5" }),
    unlinkedStage: await idOf("stages", { workspace_id: 1, name: `S${RECORDS}` }),
    otherWorkspaceStage: await idOf("stages", { workspace_id: 2, name: "S5" })
  };
  const held = await tasks.withTransaction(WORKSPACE, async (tx) => {
    const locked = await tasks.lockMany(ids, { ...tx, include: ["stage"] });
    assert.equal(locked.length, 1000);
    assert.ok(locked.every((task) => task.stage?.id === String(task.stageId)));
    const answer = {};
    for (const [row, id] of Object.entries(rows)) {
      answer[row] = !(await free(knex, row.endsWith("Stage") ? "stages" : "tasks", id));
    }
    return answer;
  });
  assert.deepEqual(held, { task: true, unlistedTask: false, otherWorkspaceTask: false, unlinkedStage: false, otherWorkspaceStage: false });
});
