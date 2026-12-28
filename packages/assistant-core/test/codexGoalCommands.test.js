import assert from "node:assert/strict";
import test from "node:test";
import { createCodexGoalCommands } from "../src/server/conversation/codexGoalCommands.js";

const goal = Object.freeze({ threadId: "thread-1", status: "active", objective: "Finish every check", createdAt: 10 });

/** Goal commands over a Codex thread holding `current`, whose session's turn reads as `turn`, recording what reaches Codex. */
function goals({ current = goal, turn = { status: "idle", active: false }, run = { active: false, providerThreadId: "thread-1" } } = {}) {
  const native = [];
  const commands = createCodexGoalCommands({
    conversationContext: async () => assert.fail("no context is prepared"),
    ensureThreadReady: async () => assert.fail("no thread is prepared"),
    publish: async () => { native.push("publish"); },
    readCodexAppServerAgentRunForSession: async () => run,
    reconcileCodexAppServerGoalUpdated: async () => {},
    submitCodexAppServerAssistantResult: async () => ({ reason: "recovered" }),
    subscribeCodexAppServerEvents: () => { native.push("subscribe"); },
    turnState: () => turn
  });
  const provider = {
    readGoal: async () => ({ goal: current }),
    setGoal: async () => { native.push("setGoal"); return { goal }; },
    clearGoal: async () => { native.push("clearGoal"); },
    setGoalStatus: async (_threadId, status) => { native.push(status); return { goal: { ...goal, status } }; },
    resumeThread: async () => { native.push("resumeThread"); }
  };
  const context = { threadId: "thread-1", session: {}, provider,
    runtime: { store: { mutateSession: async (_sessionId, change) => change(), writeAgentRunEvent: async () => { native.push("write"); } } } };
  return { commands, native, update: (input, threadId = "thread-1") => commands.updateCodexAppServerGoal("session-1",
    { threadId: "thread-1", objective: goal.objective, createdAt: goal.createdAt, ...input }, { context: { ...context, threadId } }) };
}

const refusal = (error, messageCode) => ({ ok: false, error, messageCode, messageParams: {} });

test("a Codex goal's input needs a known action, and a goal to set needs an objective and at most a positive whole token budget", () => {
  const { commands } = goals();
  assert.deepEqual(commands.validateCodexAppServerGoalInput({ action: "restart" }),
    refusal("Choose set, pause, resume, or cancel.", "assistant.codex.goalActionInvalid"));
  assert.deepEqual(commands.validateCodexAppServerGoalInput(), refusal("Choose set, pause, resume, or cancel.", "assistant.codex.goalActionInvalid"));
  for (const input of [{}, { objective: "  " }, { objective: 7 }, { objective: "Ship", tokenBudget: 0 }, { objective: "Ship", tokenBudget: -5 },
    { objective: "Ship", tokenBudget: 1.5 }, { objective: "Ship", tokenBudget: "100" }]) {
    assert.deepEqual(commands.validateCodexAppServerGoalInput({ action: "set", ...input }),
      refusal("Enter a goal objective and an optional positive whole-number token budget.", "assistant.codex.goalObjectiveInvalid"), JSON.stringify(input));
  }
  for (const input of [{ action: "set", objective: "Ship" }, { action: "set", objective: "Ship", tokenBudget: 5000 }, { action: "pause" },
    { action: "resume" }, { action: "cancel" }]) {
    assert.equal(commands.validateCodexAppServerGoalInput(input), null, JSON.stringify(input));
  }
});

test("each refused Codex goal update says exactly why, and sends Codex nothing", async () => {
  const changed = refusal("The Codex goal changed. Refresh it before trying again.", "assistant.codex.goalChanged");
  for (const [label, setup, input, expected, threadId] of [
    ["another conversation", {}, { action: "pause", threadId: "thread-2" },
      refusal("The Codex conversation changed. Refresh the goal before trying again.", "assistant.codex.goalConversationChanged")],
    ["no conversation yet, for anything but set", {}, { action: "pause", threadId: "" },
      refusal("The Codex conversation changed. Refresh the goal before trying again.", "assistant.codex.goalConversationChanged"), ""],
    ["a stopped conversation", { turn: { status: "observation_lost", active: false } }, { action: "set", objective: "Next" },
      refusal("Resume or send a message to restore the stopped conversation before setting a goal.", "assistant.codex.goalConversationStopped")],
    ["a goal still running", {}, { action: "set", objective: "Next" },
      refusal("The Codex goal changed. Refresh it before setting a new goal.", "assistant.codex.goalChangedBeforeSet")],
    ["a different completed goal", { current: { ...goal, status: "complete", createdAt: 11 } }, { action: "set", objective: "Next" },
      refusal("The Codex goal changed. Refresh it before setting a new goal.", "assistant.codex.goalChangedBeforeSet")],
    ["no goal", { current: null }, { action: "pause" }, changed],
    ["a completed goal", { current: { ...goal, status: "complete" } }, { action: "cancel" }, changed],
    ["an older goal", {}, { action: "resume", createdAt: 9 }, changed],
    ["another objective", {}, { action: "pause", objective: "Older objective" }, changed],
    ["a blocked goal paused", { current: { ...goal, status: "blocked" } }, { action: "pause" },
      refusal("This goal is already stopped. Refresh its details.", "assistant.codex.goalAlreadyStopped")],
    ["a stop Codex has not confirmed", { turn: { status: "observation_lost", active: true } }, { action: "pause" },
      refusal("Codex has not yet confirmed a stop. Retry after the service has stopped.", "assistant.codex.goalStopUnconfirmed")],
    ["an active goal resumed", {}, { action: "resume" },
      refusal("This goal cannot be resumed from its current status. Refresh its details.", "assistant.codex.goalNotResumable")],
    ["a budget-limited goal resumed", { current: { ...goal, status: "budgetLimited" } }, { action: "resume" },
      refusal("This goal cannot be resumed from its current status. Refresh its details.", "assistant.codex.goalNotResumable")]
  ]) {
    const { update, native } = goals(setup);
    assert.deepEqual(await update(input, threadId), expected, label);
    assert.deepEqual(native, [], `${label}: nothing reaches Codex`);
  }

  const replaced = goals({ turn: { status: "observation_lost", active: false }, current: { ...goal, status: "paused" },
    run: { active: false, providerThreadId: "thread-2" } });
  await assert.rejects(replaced.update({ action: "resume" }), { message: "The assistant changed. Refresh before resuming.",
    messageCode: "assistant.codex.assistantChangedRefresh", messageParams: {} });
  assert.deepEqual(replaced.native, ["subscribe"], "a stopped conversation another run replaced is not resumed");

  const accepted = goals({ current: { ...goal, status: "paused" } });
  assert.deepEqual(await accepted.update({ action: "resume" }), { ok: true, status: "available", threadId: "thread-1", goal: { ...goal, status: "active" } });
  assert.deepEqual(accepted.native, ["subscribe", "active", "publish"]);
});
