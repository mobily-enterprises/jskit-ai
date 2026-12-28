import assert from "node:assert/strict";
import test from "node:test";
import { createConversationRuntime, createMemoryConversationStorage } from "../src/server/conversation/index.js";

// Two copies of an application share one conversation storage, as servers share their database: a message cancelled
// through one copy (its delivery uncertain, so its person cancelled it) and sent again through the other is refused
// there too, its cancellation saved with the conversation, never kept in one copy's memory only.
test("a message cancelled through one server is refused when it is sent through another", async t => {
  const storage = createMemoryConversationStorage();
  const server = () => {
    const runtime = createConversationRuntime({ storage, authorize: () => true,
      apiClientFactory: { resolveClient() { assert.fail("A cancelled message never reaches the model."); } } });
    t.after(() => runtime.close());
    return runtime;
  };
  const [a, b] = [server(), server()];
  const configuration = { systemPrompt: "Plan the person's week." };
  const onA = await a.open({ id: "week", configuration });
  assert.deepEqual(await onA.cancelDelivery({ messageId: "sunday" }),
    { ok: true, cancelled: true, messageId: "sunday", interrupted: false });

  const onB = await b.open({ id: "week" });
  await assert.rejects(onB.send({ messageId: "sunday", text: "And Sunday?" }), { code: "conversation_message_cancelled" });
  await assert.rejects(onA.send({ messageId: "sunday", text: "And Sunday?" }), { code: "conversation_message_cancelled" },
    "The server that cancelled it refuses it as it did");
  assert.deepEqual((await onB.read()).conversationLog, [], "Nothing was saved");
});

// The newest 100 cancelled messages are kept, in memory and with the conversation; an older one may be sent again.
test("past 100 cancelled messages the oldest is forgotten in memory and in storage, and the newest 100 are still refused on every server", async t => {
  const storage = createMemoryConversationStorage();
  let modelCalls = 0;
  const server = () => {
    const runtime = createConversationRuntime({ storage, authorize: () => true,
      apiClientFactory: { resolveClient() { modelCalls += 1; throw new Error("No model answers in this test."); } } });
    t.after(() => runtime.close());
    return runtime;
  };
  const [a, b] = [server(), server()];
  const onA = await a.open({ id: "year", configuration: { systemPrompt: "Plan the person's year." } });
  const ids = Array.from({ length: 101 }, (_, index) => `day-${index}`);
  for (const messageId of ids) await onA.cancelDelivery({ messageId });
  const saved = await storage.read("year", transaction => transaction.readMetadata());
  assert.deepEqual(saved.runtime.cancelledMessageIds, ids.slice(1), "the conversation keeps the newest 100");

  const onB = await b.open({ id: "year" });
  for (const conversation of [onA, onB]) {
    for (const messageId of [ids[1], ids[50], ids[100]]) {
      await assert.rejects(conversation.send({ messageId, text: "And this day?" }), { code: "conversation_message_cancelled" }, messageId);
    }
  }
  assert.equal(modelCalls, 0, "no cancelled message reaches the model");
  // The forgotten message is no longer refused as cancelled: it goes on to ask the model.
  await assert.rejects(onA.send({ messageId: ids[0], text: "And the first day?" }), { message: "No model answers in this test." },
    "the first server forgot the oldest");
  assert.equal(modelCalls, 1, "the forgotten message was sent");
});
