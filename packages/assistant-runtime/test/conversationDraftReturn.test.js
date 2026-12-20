import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { effectScope } from "vue";
import { createConversationRuntime } from "../src/client/composables/conversationRuntime.js";

function memoryStorage() {
  const values = new Map();
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key)
  };
}

// A socket that answers each subscription with the conversation's current state.
function answeringSocket(read) {
  const socket = {
    connected: true,
    on() {},
    off() {},
    timeout() { return socket; },
    emit(name, _input, acknowledge) {
      if (name === "assistant.conversation.subscribe") acknowledge(null, { ok: true, streamEpoch: "epoch", state: read() });
    }
  };
  return socket;
}

// One retained conversation over its draft storage. Its sends never answer,
// so a dispatched message stays in flight.
async function openConversation(t, { status = "ready", storage = memoryStorage(), deferWhileWorking = false } = {}) {
  const state = () => ({ id: "chat:1", status, capabilities: { steering: false, attachments: true }, conversationLog: [] });
  const sent = [];
  const scope = effectScope();
  t.after(() => scope.stop());
  const runtime = scope.run(() => createConversationRuntime({
    identity: { conversationId: "chat:1", targetSurfaceId: "home", hostSurfaceId: "home", workspaceSlug: "", actorKey: "42" },
    api: {
      async readConversation() { return state(); },
      sendConversationMessage(_id, input) { sent.push(input); return new Promise(() => {}); }
    },
    socket: answeringSocket(state),
    actorKey: "42",
    placement: { subscribe: () => () => {}, getContext: () => ({}) },
    readers: new Map([[Symbol("view"), { active: true }]]),
    retain: () => ({}),
    queueWhileSending: undefined,
    deferWhileWorking,
    admitWhileWorking: false,
    draftStorage: { storage, key: "chat:1:draft" },
    application: null,
    goalReadEnabled: false
  }));
  for (let attempt = 0; attempt < 50 && !runtime.available.value; attempt += 1) await delay(1);
  assert.equal(runtime.available.value, true, "the conversation is ready for a draft");
  return { runtime, scope, sent, storage };
}

/** Polls `check` until it holds, failing with `message` after two seconds. */
async function until(check, message) {
  for (const deadline = Date.now() + 2_000; !check();) {
    assert.ok(Date.now() < deadline, message);
    await delay(1);
  }
}

const saved = storage => JSON.parse(storage.getItem("chat:1:draft") || "{}");

test("a draft whose send ends before any delivery record goes back to the draft", async t => {
  const { runtime, sent } = await openConversation(t);
  runtime.draft.value = "First words";
  void runtime.submitDraft({ message: "First words" });
  await until(() => sent.length > 0, "the first message never went out");
  assert.equal(sent.length, 1, "the first message is in flight");
  // A binding that neither queues nor steers refuses a second send while the first is in flight.
  runtime.draft.value = "Second words";
  assert.equal(await runtime.submitDraft({ message: "Second words" }), false);
  assert.equal(runtime.draft.value, "Second words", "the refused draft is given back");
  assert.deepEqual(runtime.delivery.state.messages.map(message => message.text), ["First words"]);
  assert.equal(sent.length, 1);
});

test("a deferred draft message not yet sent returns to the saved draft when its conversation is released", async t => {
  const storage = memoryStorage();
  const first = await openConversation(t, { status: "working", deferWhileWorking: true, storage });
  first.runtime.draft.value = "Follow-up words";
  void first.runtime.submitDraft({ message: "Follow-up words" });
  await until(() => first.runtime.delivery.state.messages.length > 0, "the follow-up never reached the delivery queue");
  assert.equal(first.runtime.delivery.state.messages[0]?.status, "pending", "the follow-up waits for the working turn");
  first.runtime.draft.value = "Typed later";
  first.scope.stop();
  assert.equal(first.sent.length, 0, "the waiting follow-up was never dispatched");
  assert.equal(saved(storage).draft, "Follow-up words\n\nTyped later");
  assert.deepEqual(saved(storage).messages, []);

  const reopened = await openConversation(t, { storage });
  assert.equal(reopened.runtime.draft.value, "Follow-up words\n\nTyped later");
  assert.deepEqual(reopened.runtime.delivery.state.messages, [], "it is not restored as an unconfirmed send");
  assert.equal(reopened.sent.length, 0);
});

test("a dispatched draft message stays saved as unconfirmed when its conversation is released", async t => {
  const storage = memoryStorage();
  const first = await openConversation(t, { storage });
  first.runtime.draft.value = "Sent words";
  void first.runtime.submitDraft({ message: "Sent words" });
  await until(() => first.sent.length > 0, "the message never went out");
  assert.equal(first.sent.length, 1);
  first.scope.stop();
  assert.equal(saved(storage).draft, "");

  const reopened = await openConversation(t, { storage });
  assert.equal(reopened.runtime.draft.value, "", "a possibly received message never returns to the draft");
  assert.deepEqual(reopened.runtime.delivery.state.messages.map(message => [message.text, message.status]),
    [["Sent words", "uncertain"]]);
});

// forking-lift: a steer whose receipt was lost puts its words back in the draft as a retry of that steer. Once its turn
// has ended, Send settles the steer from its receipt and answers only what the server reported, for the retry and for
// the same words typed again: delivered is not sent again, not sent is sent once as itself, cancelled stays cancelled
// (the retry's words return to the composer, to send once as a new message), and unknown or a state the runtime does
// not know, or a receipt naming another message, holds Send with the reason a host shows.
async function steerLeftUncertain(t, receipt) {
  let status = "working";
  const sent = [];
  const inspected = [];
  const state = () => ({ id: "chat:1", status, capabilities: { steering: true, attachments: true }, conversationLog: [] });
  const scope = effectScope();
  t.after(() => scope.stop());
  const runtime = scope.run(() => createConversationRuntime({
    identity: { conversationId: "chat:1", targetSurfaceId: "home", hostSurfaceId: "home", workspaceSlug: "", actorKey: "42" },
    api: {
      async readConversation() { return state(); },
      async sendConversationMessage(_id, input) {
        sent.push(input);
        // The first, the steer, loses its receipt; a later send is answered.
        if (sent.length === 1) throw new Error("Connection closed before the receipt arrived.");
        return { status: "accepted", messageId: input.messageId, turnId: input.messageId };
      },
      async inspectConversationDelivery(_id, messageId) {
        inspected.push(messageId);
        // "accepted-elsewhere" is a receipt for another message: it says nothing about this one.
        if (receipt === "accepted-elsewhere") return { status: "accepted", messageId: "another-message" };
        return { status: receipt, messageId, ...(receipt === "not-sent" ? { error: "This message was not sent." } : {}) };
      }
    },
    socket: answeringSocket(state),
    actorKey: "42",
    placement: { subscribe: () => () => {}, getContext: () => ({}) },
    readers: new Map([[Symbol("view"), { active: true }]]),
    retain: () => ({}),
    queueWhileSending: undefined,
    deferWhileWorking: false,
    admitWhileWorking: false,
    draftStorage: { storage: memoryStorage(), key: "chat:1:draft" },
    application: null,
    goalReadEnabled: false
  }));
  await until(() => runtime.available.value && runtime.steerable.value, "the working turn never accepted steering");
  runtime.draft.value = "Steer these words";
  assert.notEqual(await runtime.submitDraft({ message: "Steer these words" }), true);
  const steerId = sent[0].messageId;
  assert.equal(runtime.delivery.find(steerId)?.status, "uncertain");
  assert.equal(runtime.draftRetry.value?.messageId, steerId, "the steer's words came back as its retry");
  assert.equal(runtime.draft.value, "Steer these words");

  // The turn ends with the steer unconfirmed.
  status = "unconfirmed";
  await runtime.reload();
  await until(() => runtime.snapshot.value.status === "unconfirmed", "the turn never ended");
  return { runtime, sent, inspected, steerId };
}

for (const receipt of ["accepted", "not-sent", "cancelled", "unknown", "superseded", "accepted-elsewhere"]) {
  test(`a steer's draft retry after its turn ended settles from its receipt: ${receipt}`, async t => {
    const { runtime, sent, inspected, steerId } = await steerLeftUncertain(t, receipt);
    const result = await runtime.submitDraft({ message: "Steer these words" });
    assert.deepEqual(inspected, [steerId], "Send checked the steer's receipt first");
    if (receipt === "accepted") {
      assert.equal(result.delivered, true);
      assert.equal(sent.length, 1, "never sent twice");
      assert.equal(runtime.draftRetry.value, null);
    } else if (receipt === "not-sent") {
      assert.equal(sent.length, 2);
      assert.equal(sent[1].messageId, steerId, "sent once, as itself");
    } else if (receipt === "cancelled") {
      assert.deepEqual([result.ok, result.status, result.delivered], [false, "cancelled", undefined], "never reported delivered");
      assert.equal(sent.length, 1);
      assert.equal(runtime.delivery.find(steerId), null, "shown as cancelled, as the bubble's Cancel leaves it");
      assert.equal(runtime.draft.value, "Steer these words", "its words are back in the composer");
      assert.equal(runtime.draftRetry.value, null, "no longer a retry of the cancelled steer");
      // Send sends those words once, as a new message.
      assert.equal((await runtime.submitDraft({ message: runtime.draft.value })).status, "accepted");
      assert.equal(sent.length, 2);
      assert.notEqual(sent[1].messageId, steerId);
      assert.equal(sent[1].text, "Steer these words");
      assert.equal(runtime.draft.value, "");
    } else {
      assert.equal(result, false, "never treated as delivered");
      assert.equal(sent.length, 1);
      assert.equal(runtime.delivery.find(steerId)?.status, "uncertain");
      assert.equal(runtime.submitBlockedReason.value, "Delivery is still unknown. Retry to check again.");
    }
  });
}

for (const receipt of ["cancelled", "superseded"]) {
  test(`the steer's words typed again after its turn ended settle from its receipt: ${receipt}`, async t => {
    const { runtime, sent, steerId } = await steerLeftUncertain(t, receipt);
    const result = await runtime.send({ message: "Steer these words" });
    if (receipt === "cancelled") {
      assert.equal(result.status, "accepted", "the typed words are a new message, sent once");
      assert.equal(sent.length, 2);
      assert.notEqual(sent[1].messageId, steerId);
    } else {
      assert.equal(result, false, "never treated as delivered");
      assert.equal(sent.length, 1);
      assert.equal(runtime.submitBlockedReason.value, "Delivery is still unknown. Retry to check again.");
    }
  });
}
