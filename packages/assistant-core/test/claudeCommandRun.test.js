import assert from "node:assert/strict";
import test from "node:test";
import { createClaudeCommandRun } from "../src/server/conversation/claudeCommandRun.js";

test("a runtime-bound Claude conversation refuses a steer when no turn of its own is running", async () => {
  const sent = [];
  const commands = createClaudeCommandRun({ bound: true, preparation: {}, send: async (...args) => { sent.push(args); return {}; },
    interrupt: async () => assert.fail("a refused steer interrupts nothing") });
  const refusal = { message: "Claude has no active turn to steer.", messageCode: "assistant.claude.noTurnToSteer", messageParams: {} };
  const command = { input: { nativeMessage: { text: "Also check the crew list." } } };

  assert.throws(() => commands.steer({ current: null }, command), refusal, "nothing is running");
  const steered = [];
  const finished = { steer: (value) => steered.push(value), entry: { nativeTurn: { read: () => ({ active: false }) } } };
  assert.throws(() => commands.steer({ current: finished }, command), refusal, "the turn it was running has finished");
  assert.deepEqual([sent, steered], [[], []]);

  const running = { ...finished, steer: async (value) => { steered.push(value); return { value: "steered" }; },
    entry: { nativeTurn: { read: () => ({ active: true }) } } };
  assert.deepEqual(await commands.steer({ current: running }, command), { value: "steered" }, "a running turn takes the steer");
  assert.deepEqual(steered, [command]);
});
