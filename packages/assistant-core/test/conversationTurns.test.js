import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryConversationStorage } from "../src/server/conversation/memoryStorage.js";
import { createReentrantConversationStorage } from "../src/server/conversation/storage.js";
import { createConversationTurns } from "../src/server/conversation/conversationTurns.js";

// One completed-envelope Claude turn run by conversationTurns. Its native delivery and its driver are doubles at the
// module's boundary: the delivery admits the request on the conversation's own native thread, as
// conversationTurnDelivery's accept does, and the driver reports native tool use as the Claude driver does, naming
// the message and native conversation each observation belongs to.

test("a completed Claude response refuses a native tool observation that names another response or native conversation", async () => {
  const storage = createReentrantConversationStorage(createMemoryConversationStorage());
  await storage.write("chat", transaction => transaction.writeMetadata({ runtime: { version: 4, engine: "claude", segmentId: "segment-1",
    predecessors: [], changeover: { lastEngine: "claude", engines: { claude: { seen: {} } } } } }));
  const observations = [];
  const entry = { id: "chat", engine: "claude", segmentId: "segment-1", bindingOwner: {}, driver: { canonicalTranscript: true },
    provider: {
      async run({ onNativeToolUse }) {
        for (const observed of [
          { messageId: "earlier-response", threadId: "chat", name: "numbers_read" },
          { messageId: "response-1", threadId: "another-conversation", name: "numbers_read" },
          { messageId: "response-1", threadId: "chat", name: "unrelated_native_tool" }
        ]) {
          observations.push(await onNativeToolUse(observed).then(() => "observed", error => error));
        }
      }
    } };
  const request = { input: { messageId: "response-1", origin: "application" }, context: { actor: { id: "owner" } }, turnId: "000001",
    completedEnvelope: true, nativeToolAttempt: false, admission: Promise.withResolvers(), progress: new Map() };
  const turnDelivery = {
    async deliverNative(deliveredEntry, _active, admitted, dispatch) {
      admitted.deliveryCommitted = Promise.resolve();
      admitted.nativeThreadId = deliveredEntry.id;
      admitted.accepted = admitted.admissionSettled = true;
      admitted.admission.resolve({ status: "accepted", messageId: admitted.input.messageId, turnId: admitted.turnId });
      await dispatch({});
    },
    async writeProgress() {}
  };
  const settled = [];
  const turns = createConversationTurns({ storage, streams: { clear() {} },
    events: { async setPhase() {}, async access() {}, async emit(_entry, event) { if (event.type === "settled") settled.push(event); } },
    entries: { readState: async () => (await storage.read("chat", transaction => transaction.readMetadata())).runtime },
    reads: {}, delivery: { async rememberNative() {} }, turnDelivery,
    catalog: { resolveToolSet: () => ({ byName: new Map([["numbers_read", {}]]) }) },
    isClosed: () => false, completedEnvelope: true, maximumToolCalls: 1, maximumFinalReply: 10_000, maximumCompletedOutput: 10_000 });

  turns.start(entry, request, {}, { token: null, settleSteer() {}, async release() {} });
  await entry.active.done;

  const retired = { statusCode: 409, code: "conversation_tool_observation_retired",
    message: "The native tool observation belongs to a retired response.",
    messageCode: "assistant.conversation.toolObservationRetired" };
  assert.equal(observations.length, 3);
  for (const refusal of observations.slice(0, 2)) {
    assert.ok(refusal instanceof Error);
    assert.deepEqual({ statusCode: refusal.statusCode, code: refusal.code, message: refusal.message, messageCode: refusal.messageCode }, retired);
  }
  assert.equal(observations[2], "observed", "The current response's own observation is accepted");
  assert.equal(request.nativeToolAttempt, false, "No refused observation records a native tool attempt");
  assert.deepEqual(settled.map(({ turnId, status, error }) => ({ turnId, status, error })), [{ turnId: "000001", status: "complete", error: "" }]);
});
