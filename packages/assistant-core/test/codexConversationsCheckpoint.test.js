import assert from "node:assert/strict";
import test from "node:test";
import { createCodexConversationCommands } from "../src/server/conversation/codexConversations.js";
import { conversationStop } from "../src/server/conversation/index.js";

const turnOutcomes = { USER_CANCELLED: "user_cancelled", INTERRUPTED: "interrupted", SERVICE_RESTART: "service_restart" };

function persistentConversationFixture() {
  const checkpoints = [];
  const listeners = new Set();
  const emit = (notification) => listeners.forEach((listener) => listener(notification));
  const completed = (status) => emit({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn-1", status } } });
  const provider = {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async readThreadStatus() { return {}; },
    // Codex reports the interrupted turn while it is stopping.
    async stopThreadForObservationLoss() { completed("interrupted"); }
  };
  const commands = createCodexConversationCommands({
    async checkpoint(_sessionId, input) { checkpoints.push(input); },
    // Outside shutdown, with no request contexts.
    isClosing: () => false, captureContext: () => null, runInContext: (_context, operation) => operation(),
    conversationPreparation: { async context() { return { result: { provider } }; } },
    namespace: (sessionId) => sessionId,
    // The provider owner still holds the provider observing the conversation;
    // a running turn holds it through the owner.
    providerSessions: { owner: { providers: new Map([["provider", provider]]), holdProvider: () => () => {} } },
    turnOutcomes
  });
  const state = commands.observeCodexConversation("session", "thread", provider);
  const startTurn = () => emit({ method: "turn/started", params: { threadId: "thread", turn: { id: "turn-1", status: "inProgress" } } });
  return { checkpoints, commands, completed, startTurn, state };
}

test("a temporary turn the person stops reaches its checkpoint as user cancelled", async () => {
  const f = persistentConversationFixture();
  f.startTurn();
  await f.commands.stopCodexAppServerConversation("session", { conversationId: "thread", persistent: true });
  assert.equal(f.checkpoints.length, 1);
  assert.equal(f.checkpoints[0].turnOutcome, "user_cancelled");
  assert.equal(f.checkpoints[0].status, "interrupted");
  // The outcome belongs to the stopped turn only.
  f.startTurn();
  f.completed("completed");
  assert.equal(f.checkpoints[1].turnOutcome, "");
});

// The checkpoint's outcome follows who or what stopped the turn, as a runtime turn's does: only a person's Stop is a
// user's cancel.
for (const [kind, stop, expected] of [
  ["a person", conversationStop({ actor: { id: "kim", displayName: "Kim Ito" } }), "user_cancelled"],
  ["the application", conversationStop({ surface: "app" }), "interrupted"],
  ["the time limit", conversationStop(undefined, { timeLimit: true }), "interrupted"],
  ["the shutdown", conversationStop(undefined), "service_restart"]
]) {
  test(`a temporary turn stopped by ${kind} reaches its checkpoint as ${expected}`, async () => {
    const f = persistentConversationFixture();
    f.startTurn();
    await f.commands.stopCodexAppServerConversation("session", { conversationId: "thread", persistent: true }, {}, { stop });
    assert.deepEqual(f.checkpoints.map(checkpoint => checkpoint.turnOutcome), [expected]);
  });
}

test("closing temporary conversations leaves the turn outcome to its status", async () => {
  const f = persistentConversationFixture();
  f.startTurn();
  await f.commands.closeCodexAppServerConversations("session");
  assert.equal(f.checkpoints.length, 1);
  assert.equal(f.checkpoints[0].turnOutcome, "");
});
