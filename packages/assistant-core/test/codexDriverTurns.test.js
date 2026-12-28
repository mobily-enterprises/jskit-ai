import assert from "node:assert/strict";
import test from "node:test";
import { createCodexDriverTurns } from "../src/server/conversation/providers/codexDriverTurns.js";

// The message delivery of one Codex driver conversation, over a run owner whose dispatchMessage answers as
// codexMessageCommands' dispatchCodexAppServerMessage does: a delivered value with the native turn it reached, or,
// for a message id its conversation store already holds, `delivered: true` with no native identity at all.

function driverTurns(dispatched) {
  const session = { binding: { threadId: "thread-1", workdir: "/work/project" },
    current: { admission: Promise.withResolvers(), admitted: false } };
  const owner = {
    async withMessageDelivery(_sessionId, _messageId, _pending, operation) { return operation(); },
    async dispatchMessage() { return dispatched; }
  };
  const connection = { stop() {}, selection() {}, connect() {}, prepareConfiguration() {}, prepare() {} };
  const turns = createCodexDriverTurns({ session, supplied: undefined, conversation: {}, sessionId: "session-1",
    providerKey: "provider-1", providerOwner: {}, owner, runtime: {}, updateBinding: async () => {},
    drainNotifications: async () => {}, connection });
  const accepted = [];
  const command = { input: { messageId: "message-1", text: "Hello." },
    async beforeDispatch() {}, async accept(value) { accepted.push(value); } };
  return { session, turns, command, accepted };
}

test("a delivered Codex message is accepted with the native turn it reached", async () => {
  const conversationTurn = { turnId: "000001" };
  const dispatched = { value: { delivered: true, ok: true, threadId: "thread-1", turnId: "native-turn-1", conversationTurn },
    nativeIdentity: { threadId: "thread-1", turnId: "native-turn-1" } };
  const { session, turns, command, accepted } = driverTurns(dispatched);
  assert.equal(await turns.sendMessage(command, {}, {}, new AbortController().signal), dispatched);
  assert.deepEqual(accepted, [{ nativeTurnId: "native-turn-1", conversationTurn }]);
  assert.equal(session.current.turnId, "native-turn-1");
  assert.equal(session.current.inputId, "message-1");
  assert.equal(session.current.admitted, true);
});

test("a Codex message reported delivered without a native turn identity is uncertain and never accepted", async () => {
  // The run owner's answer for a message id its store already holds.
  const { session, turns, command, accepted } = driverTurns({
    value: { delivered: true, duplicate: true, ok: true, operationOutcome: "message_already_delivered" }, session: {} });
  await assert.rejects(turns.sendMessage(command, {}, {}, new AbortController().signal), {
    code: "conversation_delivery_uncertain", delivery: "uncertain",
    message: "The native delivery has no exact turn identity. Inspect this message's receipt before continuing."
  });
  assert.deepEqual(accepted, []);
  assert.equal(session.current.admitted, false);
  assert.equal(session.current.turnId, undefined);
});
