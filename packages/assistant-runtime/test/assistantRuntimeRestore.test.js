import assert from "node:assert/strict";
import test from "node:test";
import { watch } from "vue";
import { mountAssistantRuntime } from "./support/mountAssistantRuntime.js";

// How the ready-made surface's runtime reopens the conversation a tab had open, names it, says when older messages
// are not shown, and refuses a message longer than the server takes instead of cutting it.

const STORAGE_KEY = "assistant.activeConversationId:home:global:7";

/** A browser tab's session storage holding `stored`, as the runtime reads it. */
function installSessionStorage(t, stored = {}) {
  const values = new Map(Object.entries(stored));
  const previous = globalThis.window;
  globalThis.window = {
    sessionStorage: {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, String(value)),
      removeItem: key => values.delete(key)
    }
  };
  t.after(() => {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
  return values;
}

/** The newest 20 conversations of the history's first page, none of them "57". */
const firstHistoryPage = () => ({
  items: Array.from({ length: 20 }, (_, index) => ({ id: String(100 + index), title: `Recent ${index}`, status: "completed" })),
  nextCursor: "next"
});

/** Settles once the tab's stored conversation has been restored (or forgotten): its restore started and ended. */
function settle(runtime) {
  const { isRestoringConversation } = runtime.state;
  return new Promise((resolve, reject) => {
    let started = isRestoringConversation.value;
    const timer = setTimeout(() => {
      stop();
      reject(new Error("The stored conversation's restore never ended."));
    }, 2_000);
    const stop = watch(isRestoringConversation, restoring => {
      if (restoring) started = true;
      else if (started) {
        clearTimeout(timer);
        stop();
        resolve();
      }
    }, { flush: "sync" });
  });
}

test("a stored conversation older than the history's first page is read by its id, and stays the tab's open one", async t => {
  const storage = installSessionStorage(t, { [STORAGE_KEY]: "57" });
  const reads = [];
  const runtime = mountAssistantRuntime(t, {
    async listConversations() { return firstHistoryPage(); },
    async getConversationMessages(conversationId, query) {
      reads.push({ conversationId, page: query.page });
      return { conversation: { id: "57", title: "Quarterly plan", status: "completed" }, page: 1, totalPages: 1,
        entries: [{ id: "1", role: "user", kind: "chat", contentText: "Plan the quarter." }] };
    }
  });
  await settle(runtime);
  assert.deepEqual(reads.map(read => read.conversationId), ["57"], "The stored conversation is read by its id");
  assert.equal(runtime.state.activeConversationId.value, "57");
  assert.equal(storage.get(STORAGE_KEY), "57", "The tab keeps it as its open conversation");
  assert.equal(runtime.state.activeConversation.value?.title, "Quarterly plan",
    "The open conversation is named though no loaded history page holds it");
  assert.equal(runtime.state.error.value, "");
});

test("a stored conversation the server no longer shows this person is forgotten quietly", async t => {
  const storage = installSessionStorage(t, { [STORAGE_KEY]: "57" });
  const runtime = mountAssistantRuntime(t, {
    async listConversations() { return firstHistoryPage(); },
    async getConversationMessages() {
      throw Object.assign(new Error("Conversation not found."), { status: 404, code: "assistant.runtime.conversation.notFound" });
    }
  });
  await settle(runtime);
  assert.equal(storage.has(STORAGE_KEY), false, "The stored id is forgotten");
  assert.equal(runtime.state.activeConversationId.value, "");
  assert.equal(runtime.state.error.value, "", "A conversation gone since is no error to show");
});

test("a conversation longer than the restore bound says that its older messages are not shown", async t => {
  installSessionStorage(t, { [STORAGE_KEY]: "57" });
  const pages = [];
  const runtime = mountAssistantRuntime(t, {
    async listConversations() { return firstHistoryPage(); },
    async getConversationMessages(conversationId, { page, pageSize }) {
      pages.push(page);
      const entries = Array.from({ length: pageSize }, (_, index) =>
        ({ id: String((page - 1) * pageSize + index + 1), role: index % 2 ? "assistant" : "user", kind: "chat", contentText: "Words." }));
      return { conversation: { id: "57", title: "Long one" }, page, totalPages: 12, entries };
    }
  });
  await settle(runtime);
  assert.equal(runtime.state.activeConversationId.value, "57");
  assert.equal(runtime.state.olderMessagesHidden.value, true, "The surface can say older messages are not shown");
  runtime.actions.startNewConversation();
  assert.equal(runtime.state.olderMessagesHidden.value, false, "A new conversation hides nothing");
});

test("a message longer than the server takes is refused whole: nothing is sent and the draft stays", async t => {
  installSessionStorage(t);
  const sent = [];
  const runtime = mountAssistantRuntime(t, {
    async listConversations() { return { items: [], nextCursor: null }; },
    async streamChat(request) { sent.push(request); }
  });
  const draft = "x".repeat(8001);
  runtime.state.input.value = draft;
  assert.equal(runtime.state.inputTooLong.value, true);
  assert.equal(runtime.state.canSend.value, false, "Send is off");
  assert.equal(await runtime.actions.sendMessage(), false);
  assert.deepEqual(sent, [], "Nothing reaches the server");
  assert.equal(runtime.state.input.value, draft, "The person's words stay in the composer");

  runtime.state.input.value = "x".repeat(8000);
  assert.equal(runtime.state.inputTooLong.value, false);
  assert.equal(runtime.state.canSend.value, true, "The longest message the server takes can be sent");
});
