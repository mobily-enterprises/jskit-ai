import assert from "node:assert/strict";
import test from "node:test";
import { createRuns } from "../src/server/index.js";
import { BOT_COLUMN, OTHER_DATABASE, agentOwner, testDatabase } from "./support/database.js";

// A reply saves its steps as each one finishes; one a stopped server left part-way is taken over
// by another server, once, and carried on from them.
const call = { type: "tool-call", toolCallId: "c1", toolName: "list_files", input: {} };
const result = { type: "tool-result", toolCallId: "c1", toolName: "list_files", output: { type: "json", value: { entries: ["notes.txt"] } } };
const steps = [{ role: "assistant", content: [call] }, { role: "tool", content: [result] }];
const quiet = (knex) => knex.raw("now() - interval '5 minutes'");

test("a reply claims its conversation, saves its steps while it runs, and is gone once it ends", { skip: OTHER_DATABASE }, async (context) => {
  const knex = await testDatabase(context);
  await knex.schema.alterTable("agent_runs", (table) => table.bigInteger("bot_id"));
  const runs = createRuns(await agentOwner(knex, { columns: { runs: BOT_COLUMN } }));
  assert.equal(await runs.claim(1, { bot_id: 9 }), true);
  assert.equal(await runs.claim(1), false, "one reply per conversation at a time");
  assert.equal((await knex("agent_runs").where({ conversation_id: 1 }).first()).bot_id, "9", "with the app's own columns");
  await runs.save(1, steps, { human: true, answers: 5 });
  const saved = await runs.saved(1);
  assert.deepEqual(saved.steps.map((message) => message.role), ["assistant", "tool"]);
  assert.deepEqual(saved.input, { human: true, answers: 5 });
  await knex("agent_runs").where({ conversation_id: 1 }).update({ heartbeat_at: quiet(knex) });
  await runs.heartbeat(1);
  assert.equal(await runs.claim(1), false, "a beating run stays its server's");
  await runs.release(1);
  assert.equal(await runs.saved(1), undefined);
  assert.equal(await runs.claim(1), true, "free again");
});

// A stale run taken over once, with its steps, and the resumer that carries it on: runs.characterization.postgres.test.js.
