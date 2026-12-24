import assert from "node:assert/strict";
import test from "node:test";
import { createCodexAppServerOutput } from "../src/server/conversation/codexOutput.js";

// The output owner with no-op publication and logging, over the runtime and provider a test supplies.
function output({ runtime = {}, provider = null } = {}) {
  return createCodexAppServerOutput({
    namespace: (sessionId) => `codex:${sessionId}`,
    createRuntime: async () => runtime,
    createStore: () => runtime.store,
    publish: async () => {},
    acquireProvider: async () => provider,
    turnState: () => ({}),
    turnStateFromAgentRun: () => ({}),
    debugLog() {},
    debugError: (error) => error,
    liveProgressMaxLength: 1000,
    messageMetadata: {},
    snapshotRecoveryItemLimit: 25
  });
}

test("a replayed Codex reply corrects its saved row through the message index, not the whole conversation", async () => {
  const upserts = [];
  const found = [];
  const store = {
    // The reply was saved before a restart, so the write is a replay.
    async writeConversationAssistantMessage() { return null; },
    async readConversationLog() { assert.fail("a replay must not read the whole conversation to find its row"); },
    async findAssistantTurn(sessionId, messageId) {
      found.push(messageId);
      return { turnId: "004990", assistant: { messageId, text: "The build passed." } };
    },
    async upsertConversationAssistantMessage(sessionId, input) {
      upserts.push(input);
      return { turnId: input.turnId, assistant: { text: input.text } };
    },
    completeConversationStreamMessage: () => null
  };
  const written = await output({ runtime: { store } }).persistAssistantReply({ store }, "session-1", {
    threadId: "thread-1", turnId: "native-turn", itemId: "item-1", text: "The build passed, with two warnings."
  });
  assert.equal(found.length, 1);
  assert.deepEqual(upserts.map(({ turnId, text }) => ({ turnId, text })),
    [{ turnId: "004990", text: "The build passed, with two warnings." }]);
  assert.equal(written.turnId, "004990");
});

test("recovering a reply whose turn the thread no longer holds stops after a bounded number of turns", async () => {
  const requests = [];
  // A long thread, newest first, one full turn per page; the turn asked for is not in it.
  const provider = {
    async listThreadTurns(_threadId, { cursor = 0, limit }) {
      requests.push(cursor);
      const index = Number(cursor);
      return { data: [{ id: `turn-${500 - index}`, items: [] }].slice(0, limit),
        nextCursor: index + 1 < 500 ? index + 1 : null };
    }
  };
  const runtime = { async getSession() { return {}; } };
  const result = await output({ runtime, provider }).submitAssistantResult("session-1", "thread-1", "retired-turn",
    { recoverFromProvider: true });
  assert.equal(result.processed, false);
  assert.ok(requests.length <= 20, `recovery read ${requests.length} turns of a 500-turn thread`);
});
