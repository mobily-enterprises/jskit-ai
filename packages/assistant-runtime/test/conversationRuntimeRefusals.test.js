import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { computed, effectScope, shallowRef } from "vue";
import { createConversationRuntime } from "../src/client/composables/conversationRuntime.js";
import { createConversationHistory } from "../src/client/composables/conversationHistory.js";
import { subscribeAssistantConversation } from "../src/client/support/subscribeAssistantConversation.js";

// What a retained conversation refuses, and what each refusal says: a goal budget the conversation does not take, an
// older history page the server repeats, draft storage without its key or methods, a message restored without its
// receipt, a prepared submission without its preparation or request, a deferred message's attachments the
// conversation stopped taking while it waited, and a delivery check that failed.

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
 * One conversation whose state is `server.state` (read by the subscription and every reload), over `api`'s other
 * operations.
 */
function openConversation(t, { state = {}, api = {}, draftStorage = undefined, deferWhileWorking = false } = {}) {
  const server = { state: { id: "chat:1", segmentId: "segment-1", status: "ready", conversationLog: [],
    capabilities: { steering: false, attachments: true }, ...state } };
  const socket = {
    connected: true,
    on() {},
    off() {},
    timeout() { return socket; },
    emit(name, _input, acknowledge) {
      if (name === "assistant.conversation.subscribe") acknowledge(null, { ok: true, streamEpoch: "epoch", state: server.state });
    }
  };
  const scope = effectScope();
  t.after(() => scope.stop());
  const runtime = scope.run(() => createConversationRuntime({
    identity: { conversationId: "chat:1", targetSurfaceId: "home", hostSurfaceId: "home", workspaceSlug: "", actorKey: "42" },
    api: { async readConversation() { return server.state; }, ...api },
    socket,
    actorKey: "42",
    placement: { subscribe: () => () => {}, getContext: () => ({}) },
    readers: new Map([[Symbol("view"), { active: true }]]),
    retain: () => ({}),
    queueWhileSending: undefined,
    deferWhileWorking,
    admitWhileWorking: false,
    draftStorage,
    application: null,
    goalReadEnabled: false
  }));
  return { runtime, server };
}

test("a goal with a token budget is refused on a conversation without goal budgets, and no goal command is sent", async t => {
  const commands = [];
  const { runtime } = openConversation(t, {
    state: { capabilities: { steering: false, attachments: true, goals: true, goalBudgets: false,
      goalCommands: { set: { delivery: "control", interruptsTurn: false } } } },
    api: {
      async readConversationGoal() { return null; },
      async updateConversationGoal(_id, request) { commands.push(request); return { ok: true }; }
    }
  });
  await until(() => runtime.goalState.value?.available === true, "the goal target never loaded");

  assert.equal(await runtime.goalState.value.set({ objective: "Ship it", tokenBudget: 5000 }), false);
  assert.equal(runtime.goalState.value.error, "This conversation does not support goal token budgets.");
  assert.deepEqual(commands, [], "no goal command is sent");
});

test("a refresh of loaded history whose older page repeats its cursor fails, saying to reload the chat", async () => {
  const turn = id => ({ turnId: id, user: { messageId: `m${id}`, role: "user", text: `Turn ${id}` }, messages: [] });
  const latest = { status: "ready", conversationLog: [turn("9")],
    pagination: { hasMoreBefore: true, nextBeforeTurnId: "9", limit: 1 } };
  const reads = [];
  const api = {
    async readConversation(_id, options) {
      reads.push(options?.beforeTurnId || "");
      if (!options) return latest;
      // The first Load older reaches turn 3; every refresh's older page names the same cursor again.
      return reads.length === 1 || options.beforeTurnId === "3"
        ? { conversationLog: [turn("3")], pagination: { hasMoreBefore: false, limit: 1 } }
        : { conversationLog: [turn("7")], pagination: { hasMoreBefore: true, nextBeforeTurnId: "9", limit: 1 } };
    }
  };
  const snapshot = shallowRef(latest);
  const yes = computed(() => true);
  const history = createConversationHistory({ api, identity: { conversationId: "chat:1" }, snapshot,
    current: yes, listening: yes, available: yes, receiveError() {} });
  assert.equal(await history.loadMore(), true, "Load older reaches turn 3");

  await assert.rejects(history.readLoadedHistory({ current: () => true }), {
    message: "Older conversation history could not be refreshed. Reload chat to try again.",
    messageCode: "assistant.runtime.history.refreshFailed"
  });
  assert.deepEqual(reads.slice(1), ["", "9"], "the refresh stops at the repeated cursor instead of reading it again");
});

test("draft storage without its key, or with storage missing a method, is refused", t => {
  const refusal = { name: "TypeError", message: "draftStorage requires an explicit key and storage with getItem, setItem and removeItem." };
  assert.throws(() => openConversation(t, { draftStorage: { storage: memoryStorage() } }), refusal);
  const { removeItem: _removeItem, ...incomplete } = memoryStorage();
  assert.throws(() => openConversation(t, { draftStorage: { storage: incomplete, key: "chat:1:draft" } }), refusal);
});

test("a message restored from draft storage without its receipt says it was not confirmed before the page closed", t => {
  const storage = memoryStorage({ draft: "", messages: [
    { id: "restored", text: "Restored words", status: "pending", payload: { message: "Restored words" } }
  ] });
  const { runtime } = openConversation(t, { draftStorage: { storage, key: "chat:1:draft" } });
  const restored = runtime.delivery.find("restored");
  assert.deepEqual([restored.status, restored.error],
    ["uncertain", "Delivery was not confirmed before this page closed. Check the conversation before retrying."]);
});

test("a prepared submission needs its preparation and an authored request, and a preparation must return a request", async t => {
  const sent = [];
  const { runtime } = openConversation(t, { api: { async sendConversationMessage(_id, request) { sent.push(request); } } });
  await until(() => runtime.available.value, "the conversation never loaded");
  const payload = { message: "Prepare this", request: { text: "Prepare this" } };

  assert.throws(() => runtime.submitPrepared(payload, {}),
    { name: "TypeError", message: "Prepared submission requires application preparation." });
  const prepare = async submission => submission.request;
  for (const unauthored of [{ message: "No request" }, { message: "Listed", request: ["text"] },
    { message: "A goal", request: { text: "A goal" }, goalRequest: { action: "set" } }]) {
    assert.throws(() => runtime.submitPrepared(unauthored, { prepare }),
      { name: "TypeError", message: "Prepared submission requires an authored conversation request." });
  }

  const result = await runtime.submitPrepared(payload, { messageId: "prepared", prepare: async () => 42 });
  assert.deepEqual(result, { ok: false, error: "Application preparation must return its conversation request or false." });
  assert.equal(runtime.delivery.find("prepared")?.error, "Application preparation must return its conversation request or false.");
  assert.deepEqual(sent, [], "nothing is sent");
});

test("a deferred message with attachments fails once the conversation stops taking attachments while it waited", async t => {
  const sent = [];
  const { runtime, server } = openConversation(t, {
    state: { status: "working" },
    deferWhileWorking: true,
    api: { async sendConversationMessage(_id, request) { sent.push(request); return { status: "accepted", messageId: request.messageId }; } }
  });
  await until(() => runtime.available.value, "the conversation never loaded");
  const sending = runtime.send({ message: "With a file", displayAttachments: [{ attachmentId: "file-1", name: "a.txt" }] },
    { messageId: "deferred" });
  await until(() => runtime.delivery.find("deferred")?.waiting, "the message never waited for the working turn");

  server.state = { ...server.state, status: "ready", capabilities: { steering: false, attachments: false } };
  await runtime.reload();
  assert.deepEqual(await sending, { ok: false, error: "This conversation no longer accepts attachments." });
  const message = runtime.delivery.find("deferred");
  assert.deepEqual([message.status, message.error], ["failed", "This conversation no longer accepts attachments."]);
  assert.deepEqual(sent, [], "the attachments are never sent");
});

test("a delivery check that fails without a reason leaves the message unconfirmed, saying the check failed", async t => {
  const storage = memoryStorage({ draft: "", messages: [
    { id: "restored", text: "Restored words", status: "uncertain", payload: { message: "Restored words" } }
  ] });
  const { runtime } = openConversation(t, { draftStorage: { storage, key: "chat:1:draft" },
    api: { async inspectConversationDelivery() { throw Object.assign(new Error(""), { status: 500 }); } } });
  await until(() => runtime.available.value, "the conversation never loaded");

  assert.equal(await runtime.inspectDelivery("restored"), false);
  const message = runtime.delivery.find("restored");
  assert.deepEqual([message.status, message.error, message.checking], ["uncertain", "Delivery could not be checked.", false]);
});

test("a subscription needs the application's shared realtime socket, with on, off and timeout", () => {
  const subscription = { conversationId: "chat:1", targetSurfaceId: "home", hostSurfaceId: "home",
    read: async () => null, onState() {} };
  for (const socket of [undefined, { on() {}, off() {} }, { on() {}, timeout() {} }, { off() {}, timeout() {} }]) {
    assert.throws(() => subscribeAssistantConversation({ ...subscription, socket }),
      { name: "TypeError", message: "Conversation subscriptions require the application's shared realtime socket." });
  }
});
