import assert from "node:assert/strict";
import test from "node:test";
import { createConversationEvents } from "../src/server/conversation/conversationEvents.js";

// A subscriber is authorized again for each event it hears. When that check fails, the subscription ends, and never
// silently: the server logs why (the subscriber, the conversation, the cause) and the subscriber hears one
// `subscription-ended` event saying so, so its page can subscribe again, or show a refusal.
function setup(authorize, { isClosed = () => false } = {}) {
  const logged = [];
  const logger = {
    warn: (fields, message) => logged.push({ level: "warn", fields, message }),
    info: (fields, message) => logged.push({ level: "info", fields, message }),
    error() {}, debug() {}
  };
  const events = createConversationEvents({
    authorize, isClosed, storage: null, streams: { read: () => null }, completedEnvelope: false, logger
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

test("two events whose checks fail together end the subscription once: one log line, one subscription-ended", async () => {
  const { events, entry, heard, logged } = setup(async () => { throw new Error("connection reset by peer"); });
  await Promise.all([events.emit(entry, { type: "phase", phase: "working" }), events.emit(entry, { type: "goal" })]);
  assert.equal(heard.length, 1);
  assert.equal(logged.length, 1);
});

// A runtime that is closing (or an entry it retired) answers every check with 409 `conversation_handle_closed`: a normal
// shutdown, not a failed check, so its end is logged as information, never as a warning.
test("a subscription ended because its conversation closed is logged as information, not as a failed check", async () => {
  const { events, entry, heard, logged } = setup(async () => true, { isClosed: () => true });
  await events.emit(entry, { type: "phase", phase: "working" });
  assert.deepEqual(heard, [{ conversationId: "conv-1", type: "subscription-ended", code: "conversation_handle_closed", status: 409 }]);
  assert.deepEqual(logged.map(({ level, fields }) => [level, fields.code]), [["info", "conversation_handle_closed"]]);
  assert.doesNotMatch(logged[0].message, /check failed/u);
});

test("an engine adapter's unknown phase is refused, and no subscriber hears it", async () => {
  const { events, entry, heard } = setup(async () => true);
  await assert.rejects(events.setPhase(entry, "thinking"), { message: "Invalid conversation phase from the engine adapter." });
  assert.equal(entry.phase, undefined);
  await events.setPhase(entry, "working", "turn-1");
  assert.deepEqual(heard, [{ conversationId: "conv-1", type: "phase", phase: "working", turnId: "turn-1" }]);
});
