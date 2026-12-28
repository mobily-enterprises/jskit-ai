import assert from "node:assert/strict";
import test from "node:test";
import { createSSRApp, inject, onScopeDispose } from "vue";
import { retainAssistantConversation } from "../src/client/conversation/retainedConversation.js";
import { createAssistantTextSubmission } from "../src/client/conversation/submitText.js";

/** An app whose conversation runtimes record when each is created and disposed, and read the app's own provide. */
function conversationApp() {
  const app = createSSRApp({ render: () => null });
  app.provide("workspace", "harbour");
  const events = [];
  let created = 0;
  const createRuntime = (readers, retain) => {
    const id = ++created;
    events.push(`created ${id} in ${inject("workspace")}`);
    onScopeDispose(() => events.push(`disposed ${id}`));
    return { id, readers, retain };
  };
  return { app, events, createRuntime };
}

test("one runtime serves every reader of an app's conversation, and goes only with its last reader", () => {
  const { app, events, createRuntime } = conversationApp();
  const view = retainAssistantConversation(app, "chat:1", createRuntime);
  const voice = retainAssistantConversation(app, "chat:1", createRuntime, { active: false });
  assert.equal(voice.runtime, view.runtime, "both readers share one runtime");
  assert.deepEqual([...view.runtime.readers.values()], [{ active: true }, { active: false }]);
  const other = retainAssistantConversation(app, "chat:2", createRuntime);
  assert.notEqual(other.runtime, view.runtime, "another conversation has its own runtime");
  const otherApp = conversationApp();
  assert.notEqual(retainAssistantConversation(otherApp.app, "chat:1", otherApp.createRuntime).runtime, view.runtime,
    "another app has its own runtime for the same key");

  const companion = view.runtime.retain();
  assert.equal(companion.runtime, view.runtime, "the runtime's retain() adds a reader to the same runtime");
  assert.equal(view.runtime.readers.size, 3);
  view.release();
  view.release();
  voice.release();
  assert.deepEqual(events, ["created 1 in harbour", "created 2 in harbour"], "a released reader leaves the runtime to the others");
  assert.equal(view.runtime.readers.size, 1);
  companion.release();
  assert.deepEqual(events.slice(2), ["disposed 1"], "the last reader's release disposes the runtime");

  const again = retainAssistantConversation(app, "chat:1", createRuntime);
  assert.equal(again.runtime.id, 3, "a conversation retained after its last release starts a new runtime");
  assert.deepEqual([...again.runtime.readers.values()], [{ active: true }]);
});

test("a runtime that fails to start leaves nothing behind, so the next reader starts it again", () => {
  const app = createSSRApp({ render: () => null });
  const events = [];
  let attempts = 0;
  const createRuntime = () => {
    attempts += 1;
    onScopeDispose(() => events.push(`disposed ${attempts}`));
    if (attempts === 1) throw new Error("The conversation could not be read.");
    return { attempts };
  };
  assert.throws(() => retainAssistantConversation(app, "chat:1", createRuntime), /The conversation could not be read\./u);
  assert.deepEqual(events, ["disposed 1"], "what the failed start set up is stopped");
  assert.deepEqual(retainAssistantConversation(app, "chat:1", createRuntime).runtime, { attempts: 2 });
});

/** A composer as a conversation keeps it, its state read by the submission, and what it sent. */
function composer(state) {
  const sent = [];
  return {
    state,
    sent,
    getState: () => ({ ...state }),
    setDraft: (draft) => { state.draft = draft; },
    submit: () => { sent.push(state.draft); return state.result; }
  };
}

const refusal = (messageCode) => (error) => {
  assert.equal(error.messageCode, messageCode);
  assert.deepEqual(error.messageParams, {});
  return true;
};

test("a companion's text sends as a message, steers a working turn, or joins a draft the person is writing", async () => {
  const idle = composer({ active: true, canSend: true, draft: "", id: "chat-1" });
  assert.equal(await createAssistantTextSubmission(idle)("  Check berth 7.  "), "send");
  assert.deepEqual(idle.sent, ["Check berth 7."]);

  const working = composer({ active: true, canSend: true, draft: "", id: "chat-1", turnActive: true });
  assert.equal(await createAssistantTextSubmission(working)("Also the crew list."), "steer");
  assert.deepEqual(working.sent, ["Also the crew list."]);

  const drafting = composer({ active: true, canSend: true, draft: "Ask about the pilot", id: "chat-1" });
  assert.equal(await createAssistantTextSubmission(drafting)("and the tug."), "draft");
  assert.equal(drafting.state.draft, "Ask about the pilot\nand the tug.", "the text joins the person's draft, which they send");
  assert.deepEqual(drafting.sent, []);

  const later = composer({ active: true, canSend: true, draft: "", id: "chat-1" });
  assert.equal(await createAssistantTextSubmission(later)("Hold this.", { sendImmediately: false }), "draft");
  assert.equal(later.state.draft, "Hold this.");
  assert.deepEqual(later.sent, []);
});

test("a companion's text is refused when the composer is not ready, the chat changes, or it cannot send in time", async (t) => {
  for (const [state, text, options] of [
    [{ active: false, canSend: true, draft: "", id: "chat-1" }, "Hello", {}],
    [{ active: true, canSend: true, draft: "", id: "chat-1" }, "   ", {}],
    [{ active: true, canSend: true, draft: "", id: "chat-1" }, "Hello", { signal: AbortSignal.abort() }]
  ]) {
    const current = composer(state);
    await assert.rejects(createAssistantTextSubmission(current)(text, options), refusal("assistant.composer.notReady"));
    assert.equal(current.state.draft, "", "a refused text writes no draft");
  }

  const switched = composer({ active: true, canSend: true, draft: "", id: "chat-1" });
  await assert.rejects(createAssistantTextSubmission({ ...switched, afterDraftChange: async () => { switched.state.id = "chat-2"; } })("Hello"),
    refusal("assistant.composer.chatChanged"));
  const edited = composer({ active: true, canSend: true, draft: "", id: "chat-1" });
  await assert.rejects(createAssistantTextSubmission({ ...edited, afterDraftChange: async () => { edited.state.draft = "Hello, and more"; } })("Hello"),
    refusal("assistant.composer.chatChanged"));
  assert.deepEqual([...switched.sent, ...edited.sent], [], "a changed chat sends nothing");

  const declined = composer({ active: true, canSend: true, draft: "", id: "chat-1", result: false });
  await assert.rejects(createAssistantTextSubmission(declined)("Hello"), refusal("assistant.composer.cannotSendYet"));

  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const waiting = composer({ active: true, canSend: false, draft: "", id: "chat-1" });
  const submitText = createAssistantTextSubmission(waiting);
  const sendsOnce = submitText("Sends once Send is enabled");
  await flush();
  t.mock.timers.tick(16);
  await flush();
  waiting.state.canSend = true;
  t.mock.timers.tick(16);
  assert.equal(await sendsOnce, "send", "the text waits for Send to be enabled");

  const blocked = composer({ active: true, canSend: false, draft: "", id: "chat-1" });
  let outcome = "waiting";
  const refused = createAssistantTextSubmission(blocked)("Never sendable", { timeoutMs: 100 })
    .then(() => { outcome = "sent"; }, (error) => { outcome = error.messageCode; });
  for (let elapsed = 0; elapsed < 96; elapsed += 16) {
    await flush();
    t.mock.timers.tick(16);
  }
  await flush();
  assert.equal(outcome, "waiting", "it keeps waiting within its time");
  t.mock.timers.tick(16);
  await refused;
  assert.equal(outcome, "assistant.composer.cannotSendYet");
  assert.equal(blocked.state.draft, "Never sendable", "the words stay in the chat box");
});
