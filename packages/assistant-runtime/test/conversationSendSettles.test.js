import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { effectScope } from "vue";
import { createConversationRuntime } from "../src/client/composables/conversationRuntime.js";

// Once no turn runs, Send settles an unconfirmed message from its receipt before it sends
// (assistantConversationBinding.browser.test.js walks the composer through it). These are the edges of that check: a
// receipt still unknown stops only the send that repeats it, a receipt counts only for the message it names, and a
// check the server refuses ends the send.

/** Polls `check` until it holds, failing with `message` after two seconds. */
async function until(check, message) {
  for (const deadline = Date.now() + 2_000; !check();) {
    assert.ok(Date.now() < deadline, message);
    await delay(1);
  }
}

function memoryStorage(saved = null) {
  const values = new Map(saved ? [["chat:1:draft", JSON.stringify(saved)]] : []);
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key)
  };
}

/**
 * A conversation whose first send loses its receipt, leaving that message unconfirmed; later sends are answered, and
 * each delivery check answers `inspect(messageId)`. `answers: false` leaves the subscription unanswered (loading).
 */
function openConversation(t, { status = "ready", inspect = () => ({ status: "unknown" }), storage = memoryStorage(), answers = true } = {}) {
  const sent = [];
  const state = () => ({ id: "chat:1", status, capabilities: { steering: false, attachments: true }, conversationLog: [] });
  const socket = {
    connected: true,
    on() {},
    off() {},
    timeout() { return socket; },
    emit(name, _input, acknowledge) {
      if (answers && name === "assistant.conversation.subscribe") acknowledge(null, { ok: true, streamEpoch: "epoch", state: state() });
    }
  };
  const scope = effectScope();
  t.after(() => scope.stop());
  const runtime = scope.run(() => createConversationRuntime({
    identity: { conversationId: "chat:1", targetSurfaceId: "home", hostSurfaceId: "home", workspaceSlug: "", actorKey: "42" },
    api: {
      async readConversation() { return state(); },
      async sendConversationMessage(_id, input) {
        sent.push(input);
        if (sent.length === 1) throw new Error("Connection closed before the receipt arrived.");
        return { status: "accepted", messageId: input.messageId, turnId: input.messageId };
      },
      async inspectConversationDelivery(_id, messageId) { return inspect(messageId); }
    },
    socket,
    actorKey: "42",
    placement: { subscribe: () => () => {}, getContext: () => ({}) },
    readers: new Map([[Symbol("view"), { active: true }]]),
    retain: () => ({}),
    queueWhileSending: undefined,
    deferWhileWorking: false,
    admitWhileWorking: false,
    draftStorage: { storage, key: "chat:1:draft" },
    application: null,
    goalReadEnabled: false
  }));
  return { runtime, sent };
}

/** Sends `words` and waits until its receipt is lost, leaving it unconfirmed. */
async function lose(runtime, sent, words) {
  await until(() => runtime.available.value, "the conversation never loaded");
  await runtime.send({ message: words }).catch(() => {});
  await until(() => runtime.delivery.find(sent[0]?.messageId)?.status === "uncertain", "the message never became unconfirmed");
  return sent[0].messageId;
}

test("a receipt still unknown stops the send that repeats it, never a different message to a ready server", async t => {
  const { runtime, sent } = openConversation(t);
  const lost = await lose(runtime, sent, "Lost words");

  assert.equal(await runtime.send({ message: "Lost words" }), false, "the same words wait for the receipt");
  assert.equal(runtime.submitBlockedReason.value, "Delivery is still unknown. Retry to check again.");
  assert.equal(runtime.canSubmit.value, true, "Send stays offered, so the person can check again");
  assert.equal(sent.length, 1);

  const result = await runtime.send({ message: "Something else" });
  assert.equal(result.status, "accepted", "a different message to a ready server goes");
  assert.deepEqual(sent.map(input => input.text), ["Lost words", "Something else"]);
  assert.equal(runtime.delivery.find(lost)?.status, "uncertain", "the lost message stays unconfirmed, still shown");
});

test("an accepted receipt naming another message never settles this one as delivered", async t => {
  const { runtime, sent } = openConversation(t, { inspect: () => ({ status: "accepted", messageId: "another-message" }) });
  const lost = await lose(runtime, sent, "Lost words");

  assert.equal(await runtime.send({ message: "Lost words" }), false, "never reported delivered");
  assert.equal(runtime.delivery.find(lost)?.status, "uncertain");
  assert.equal(sent.length, 1);
});

test("a delivery check the server refuses ends the send, without an error", async t => {
  const refusal = Object.assign(new Error("Forbidden."), { status: 403, code: "conversation_forbidden" });
  const { runtime, sent } = openConversation(t, { inspect: () => { throw refusal; } });
  await lose(runtime, sent, "Lost words");

  assert.equal(await runtime.send({ message: "Something else" }), false);
  assert.equal(runtime.accessDenied.value, true);
  assert.equal(sent.length, 1);
});

test("the reason Send is held can be read while the conversation loads, with an unconfirmed message restored", t => {
  const storage = memoryStorage({ draft: "", messages: [{ id: "restored", text: "Restored words", status: "uncertain",
    payload: { message: "Restored words" } }] });
  const { runtime } = openConversation(t, { storage, answers: false });
  assert.equal(runtime.delivery.find("restored")?.status, "uncertain");
  assert.equal(runtime.submitBlockedReason.value, "An earlier message's delivery is unconfirmed. It is checked when this turn ends.");
  assert.equal(runtime.canSubmit.value, false);
});

test("of two unconfirmed messages with the same words, the delivered one keeps Send from sending them again", async t => {
  const message = id => ({ id, text: "Same words", status: "uncertain", payload: { message: "Same words" } });
  const storage = memoryStorage({ draft: "", messages: [message("not-sent"), message("delivered")] });
  const { runtime, sent } = openConversation(t, { storage, inspect: messageId => messageId === "delivered"
    ? { status: "accepted", messageId }
    : { status: "not-sent", messageId, error: "This message was not sent." } });
  await until(() => runtime.available.value, "the conversation never loaded");

  const result = await runtime.send({ message: "Same words" });
  assert.deepEqual([result.delivered, result.messageId], [true, "delivered"]);
  assert.equal(sent.length, 0, "never sent again");
});
