import assert from "node:assert/strict";
import test from "node:test";
import { createClaudeConversationGoals } from "../src/server/conversation/claudeConversationGoals.js";

const goal = Object.freeze({ objective: "Finish every check", createdAt: "2026-10-01T01:00:00.000Z", status: "active" });

/** One conversation's goals over a native history holding `history`, recording what reaches Claude. */
function goals(history = { goal }) {
  const native = [];
  const retained = [];
  const owner = createClaudeConversationGoals({
    conversationId: "chat-1",
    readHistory: async () => history,
    interrupt: async () => { native.push("interrupt"); },
    send: async ({ message }) => { native.push(message); },
    readRetainedGoal: () => retained.at(-1) ?? null,
    saveRetainedGoal: async (value) => { retained.push(value); }
  });
  return { owner, native, retained };
}

const current = (fields) => ({ threadId: "chat-1", createdAt: goal.createdAt, objective: goal.objective, ...fields });
const refused = (message, messageCode) => ({ status: 400, code: "conversation_invalid_goal", message, messageCode, delivery: "not-sent" });

test("a Claude goal refuses a second goal, a block without its reason, and an unknown action, before anything reaches Claude", async () => {
  const { owner, native, retained } = goals();
  await assert.rejects(owner.update({ action: "set", objective: "Another goal" }),
    refused("Cancel the existing goal before setting another.", "assistant.claude.goalAlreadySet"));
  for (const reason of [undefined, "   ", "x".repeat(1001)]) {
    await assert.rejects(owner.update(current({ action: "block", reason })),
      refused("An active Claude goal needs a blocker reason of up to 1,000 characters.", "assistant.claude.goalBlockerReasonRequired"),
      `a blocker reason of ${JSON.stringify(reason)?.length ?? 0} characters`);
  }
  await assert.rejects(owner.update(current({ action: "restart" })), refused("Unknown Claude goal action.", "assistant.claude.goalActionUnknown"));
  assert.deepEqual([native, retained], [[], []], "a refused update sends Claude nothing and retains nothing");

  const paused = goals({ goal });
  await paused.owner.update(current({ action: "pause" }));
  await assert.rejects(paused.owner.update(current({ action: "block", reason: "Waiting for the pilot." })),
    refused("An active Claude goal needs a blocker reason of up to 1,000 characters.", "assistant.claude.goalBlockerReasonRequired"),
    "only an active goal can be blocked");
  assert.deepEqual(paused.native, ["interrupt"]);

  const done = goals({ goal: { ...goal, status: "complete" } });
  await done.owner.update({ action: "set", objective: "  The next goal  " });
  assert.deepEqual(done.native, ["/goal The next goal"], "a complete goal makes way for the next");
  const blocked = goals();
  await blocked.owner.update(current({ action: "block", reason: " Waiting for the pilot. " }));
  assert.deepEqual(blocked.retained, [{ ...goal, status: "blocked", reason: "Waiting for the pilot." }]);
  assert.deepEqual(blocked.native, ["interrupt"]);
});
