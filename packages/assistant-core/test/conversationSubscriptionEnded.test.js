import assert from "node:assert/strict";
import test from "node:test";
import { createConversationEvents } from "../src/server/conversation/conversationEvents.js";

// A subscriber is authorized again for each event it hears. When that check fails, the subscription ends, and never
// silently: the server logs why (the subscriber, the conversation, the cause) and the subscriber hears one
// `subscription-ended` event saying so, so its page can subscribe again, or show a refusal.
function setup(authorize) {
  const logged = [];
  const logger = {
    warn: (fields, message) => logged.push({ fields, message }),
    info() {}, error() {}, debug() {}
  };
  const events = createConversationEvents({
    authorize, isClosed: () => false, storage: null, streams: { read: () => null }, completedEnvelope: false, logger
  });
  const entry = { id: "conv-1", listeners: new Set(), pending: Promise.resolve() };
  const heard = [];
  entry.listeners.add({ context: { actor: { id: "user-7" } }, listener: event => heard.push(event), authorizedAt: 0 });
  return { events, entry, heard, logged };
}

test("a subscriber whose check throws hears its subscription end, and the server logs why", async () => {
  const { events, entry, heard, logged } = setup(async () => { throw new Error("connection reset by peer"); });
  await events.emit(entry, { type: "phase", phase: "working" });
  assert.deepEqual(heard, [{ conversationId: "conv-1", type: "subscription-ended", code: "assistant_subscription_check_failed", status: 500 }]);
  assert.equal(entry.listeners.size, 0);
  assert.equal(logged.length, 1);
  assert.equal(logged[0].fields.conversationId, "conv-1");
  assert.equal(logged[0].fields.actorId, "user-7");
  assert.equal(logged[0].fields.status, 500);
  assert.equal(logged[0].fields.err.message, "connection reset by peer");

  // Ended: later events no longer reach it.
  await events.emit(entry, { type: "phase", phase: "" });
  assert.equal(heard.length, 1);
});

test("a subscriber the check refuses hears its subscription end as a refusal", async () => {
  const { events, entry, heard, logged } = setup(async () => false);
  await events.emit(entry, { type: "settled", turnId: "turn-1" });
  assert.deepEqual(heard, [{ conversationId: "conv-1", type: "subscription-ended", code: "conversation_forbidden", status: 403 }]);
  assert.equal(logged[0].fields.status, 403);
  assert.equal(logged[0].fields.code, "conversation_forbidden");
});
