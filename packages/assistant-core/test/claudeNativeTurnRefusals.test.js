import assert from "node:assert/strict";
import test from "node:test";
import { claudeNativeMessageId } from "../src/server/conversation/claudeHistory.js";
import { createClaudeConversationTurn } from "../src/server/conversation/claudeNativeTurn.js";

const delta = (text) => ({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } });

test("a Claude turn refuses output past its limit, a second begin while it works, and a reset before it is stopped", async () => {
  const events = [];
  const turn = createClaudeConversationTurn({ conversationId: "native-session", onEvent: async (event) => events.push(event) });
  const client = { async send(_message, { messageId }) { await turn.receive({ type: "user", uuid: messageId, session_id: "native-session" }); },
    async interrupt() {} };
  turn.begin({ id: "turn-1", maxOutputCharacters: 10 });
  assert.throws(() => turn.begin({ id: "turn-2" }), { message: "This Claude turn is still working.", messageCode: "assistant.claude.turnStillWorking" });
  assert.throws(() => turn.reset(), { message: "Stop Claude before resetting its turn view.", messageCode: "assistant.claude.stopBeforeReset" });

  await turn.send(client, "Hello", { messageId: claudeNativeMessageId("first"), accept: async () => {} });
  await turn.receive({ type: "stream_event", event: { type: "message_start", message: { id: "reply" } } });
  await turn.receive({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
  await turn.receive(delta("0123456789"));
  assert.equal(events.filter((event) => event.type === "text").map((event) => event.text).join(""), "0123456789", "output up to the limit streams");
  await assert.rejects(turn.receive(delta("!")), { message: "Claude output exceeded its size limit.", messageCode: "assistant.claude.outputTooLarge" });

  turn.stop();
  turn.reset();
  assert.equal(turn.begin({ id: "turn-2" }) > 0, true, "a stopped turn can be reset and begun again");
  assert.equal(turn.read().turnId, "turn-2");
  turn.stop();
});
