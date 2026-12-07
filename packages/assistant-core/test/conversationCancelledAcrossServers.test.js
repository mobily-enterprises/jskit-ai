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
