import assert from "node:assert/strict";
import test from "node:test";
import { createConversationGoals } from "../src/server/conversation/conversationGoals.js";

// Codex's goal commands, which every shipping driver with goals offers in full: an engine without one of them is
// a driver these tests describe here.
const allCommands = { set: { delivery: "control" }, resume: { delivery: "control" }, pause: { delivery: "control" },
  cancel: { delivery: "control" } };

/**
 * An open conversation's goals over `entry`'s driver and native provider, with the runtime's saved `state`. Access is
 * allowed; a refused command reaches no native goal, no send and no stop.
 */
function goals({ commands = allCommands, conversation, segmentId = "codex:thread-1", state = {}, readGoal } = {}) {
  const entry = { id: "conversation", pending: Promise.resolve(), engine: "codex", segmentId, conversation,
    driver: { capabilities: { goals: true, goalBudgets: true, goalCommands: commands } },
    provider: { readGoal, updateGoal: () => assert.fail("A refused goal command reaches no native goal.") } };
  const owner = createConversationGoals({
    events: { async access() {}, async emit() {} },
    entries: { async readState() { return { segmentId, binding: {}, configuration: {}, ...state }; } },
    reads: { capabilities: () => ({ goals: true }), findSubmittedTurn: async () => null },
    sending: { admitSend: () => assert.fail("A refused goal command sends nothing.") },
    stopping: { stop: () => assert.fail("A refused goal command stops nothing.") },
    catalog: null
  });
  return { entry, owner };
}

test("a goal command the engine does not offer is refused before it reaches the native goal", async () => {
  const { entry, owner } = goals({ commands: { set: allCommands.set } });
  for (const action of ["pause", "resume", "cancel"]) {
    await assert.rejects(owner.updateGoal(entry, {}, { action, expectedSegmentId: entry.segmentId, expectedGoalId: "goal-1" }),
      { statusCode: 400, code: "conversation_goal_command_unsupported", message: "This connection does not support that goal command.",
        messageCode: "assistant.conversation.goalCommandUnsupported" }, action);
  }
});

test("a bound conversation with no native conversation yet refuses every goal command but set", async () => {
  const { entry, owner } = goals({ conversation: {}, segmentId: null });
  for (const action of ["pause", "resume", "cancel"]) {
    await assert.rejects(owner.updateGoal(entry, {}, { action, expectedSegmentId: null, expectedGoalId: "goal-1" }),
      { statusCode: 409, code: "conversation_goal_changed", message: "This command requires an existing native conversation.",
        messageCode: "assistant.conversation.goalNeedsNativeConversation" }, action);
  }
});

test("a bound conversation whose native goal cannot be read says so instead of reading no goal", async () => {
  const reads = [];
  const { entry, owner } = goals({ conversation: {}, async readGoal(request) {
    reads.push(request.configuration);
    return { goal: null, nativeResult: { ok: false, status: "unavailable" } };
  } });
  await assert.rejects(owner.readGoal(entry, {}, "canonical"), { statusCode: 503, code: "conversation_goal_unavailable",
    message: "The native goal is unavailable. Try reading its status again." });
  assert.deepEqual(reads, [{}], "the native goal was asked with the saved configuration");
  assert.equal(entry.goal, undefined, "an unread goal is not taken as no goal");
  assert.deepEqual(await owner.readGoal(entry, {}, "native"), { ok: false, status: "unavailable" },
    "the native representation gets the native result as it is");
});
