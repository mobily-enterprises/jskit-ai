import assert from "node:assert/strict";
import test from "node:test";
import knex from "knex";
import memoriesMigration from "../migrations/assistant_memories.cjs";
import memoriesForeignKeysMigration from "../migrations/constraints/assistant_memories_foreign_keys.cjs";

async function workspaceKeys(db) {
  return (await db.raw("PRAGMA foreign_key_list(??)", ["assistant_memories"]))
    .filter(key => key.table === "workspaces").map(key => ({ from: key.from, on_delete: key.on_delete }));
}

async function freshTable(t) {
  const db = knex({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });
  t.after(() => db.destroy());
  // Package table migrations run before workspaces-core's, so no workspaces table exists yet.
  await memoriesMigration.up(db);
  assert.deepEqual(await workspaceKeys(db), []);
  return db;
}

test("a workspace's assistant memory gets its workspaces key in the constraints phase, once, so it goes with its workspace", async t => {
  const db = await freshTable(t);
  await db.schema.createTable("workspaces", table => table.bigInteger("id").primary());
  await memoriesForeignKeysMigration.up(db);
  assert.deepEqual(await workspaceKeys(db), [{ from: "workspace_id", on_delete: "CASCADE" }]);
  await memoriesForeignKeysMigration.up(db);
  assert.deepEqual(await workspaceKeys(db), [{ from: "workspace_id", on_delete: "CASCADE" }]);

  await db.raw("PRAGMA foreign_keys = ON");
  await db("workspaces").insert({ id: 7 });
  await db("assistant_memories").insert({ workspace_id: 7, memory_text: "Team note.", revision: 1 });
  await db("workspaces").where({ id: 7 }).delete();
  assert.deepEqual(await db("assistant_memories").select("workspace_id"), []);

  await memoriesForeignKeysMigration.down(db);
  assert.deepEqual(await workspaceKeys(db), []);
});

test("an application without a workspaces table gets no workspaces key on its assistant memory", async t => {
  const db = await freshTable(t);
  await memoriesForeignKeysMigration.up(db);
  assert.deepEqual(await workspaceKeys(db), []);
});
