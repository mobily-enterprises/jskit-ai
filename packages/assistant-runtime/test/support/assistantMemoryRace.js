import assert from "node:assert/strict";
import knex from "knex";
import { createPackageTestKnex } from "@jskit-ai/database-runtime/server/testDatabases";
import memoriesMigration from "../../migrations/assistant_memories.cjs";
import { ACTION_READ_ASSISTANT_MEMORY, ACTION_WRITE_ASSISTANT_MEMORY } from "../../src/server/assistantMemoryActions.js";
import { AVA, BEN, memoryDatabase, memoryServer } from "./assistantMemoryFixture.js";

// Two copies of the application on one database save the same workspace's memory at once, each against the revision
// both read: exactly one save is written and the other refused, on every database. The SQLite, MySQL and PostgreSQL
// test files each run it on theirs.

/**
 * Both servers on one SQLite database, through one Knex.
 * @param {import("node:test").TestContext} t
 */
async function sqliteDatabases(t) {
  const database = await memoryDatabase(t);
  return { a: database, b: database, destroy: async () => {} };
}

/**
 * Both servers on one test database of the run's DB_CLIENT (createPackageTestKnex's), each through a Knex of its own,
 * as two servers have.
 * @param {"mysql2" | "pg"} client
 */
function claimedDatabases(client) {
  return async () => {
    const teardown = [];
    const a = await createPackageTestKnex({ after: cleanup => teardown.push(cleanup) },
      { environment: { ...process.env, DB_CLIENT: client } });
    await memoriesMigration.up(a);
    const b = knex(a.client.config);
    return { a, b, async destroy() {
      await b.destroy();
      for (const cleanup of teardown) await cleanup();
    } };
  };
}

const ROUNDS = 12;

/**
 * Server A saves as Ava and server B as Ben, at once, against the revision both read, ROUNDS times: each round exactly
 * one save is written and the other is refused as stale, and the note is the winner's.
 * @param {import("node:test").TestContext} t
 */
async function oneSaveWinsEachRevision(t, databases) {
  const database = await databases(t);
  let servers;
  try {
    servers = { a: await memoryServer(t, database.a), b: await memoryServer(t, database.b) };
  } finally {
    // The database goes after both servers have closed: t.after hooks run in the order they were added.
    t.after(() => database.destroy());
  }
  const winners = [];
  for (let revision = 0; revision < ROUNDS; revision += 1) {
    const outcomes = await Promise.allSettled([
      servers.a.run(AVA, ACTION_WRITE_ASSISTANT_MEMORY, { expectedRevision: revision, text: `Ava's note ${revision}.` }),
      servers.b.run(BEN, ACTION_WRITE_ASSISTANT_MEMORY, { expectedRevision: revision, text: `Ben's note ${revision}.` })
    ]);
    const written = outcomes.filter(outcome => outcome.status === "fulfilled");
    const refused = outcomes.filter(outcome => outcome.status === "rejected");
    assert.equal(written.length, 1, `Round ${revision}: exactly one save is written (${JSON.stringify(outcomes)})`);
    assert.equal(refused.length, 1);
    assert.equal(refused[0].reason.code, "assistant.memory.stale", String(refused[0].reason?.stack || refused[0].reason));
    assert.equal(written[0].value.revision, revision + 1);
    winners.push(written[0].value.text);
    const read = await servers.b.run(BEN, ACTION_READ_ASSISTANT_MEMORY);
    assert.deepEqual([read.revision, read.text], [revision + 1, written[0].value.text], "The note is the winner's, on every server");
  }
  return winners;
}

export { claimedDatabases, oneSaveWinsEachRevision, sqliteDatabases };
