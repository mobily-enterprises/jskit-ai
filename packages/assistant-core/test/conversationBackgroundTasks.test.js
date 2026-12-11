import assert from "node:assert/strict";
import test from "node:test";
import { createConversationRuntime, createMemoryConversationStorage } from "../src/server/conversation/index.js";
import { CodexAppServerAgentProvider } from "../src/server/conversation/codexProvider.js";
import { apiOptions } from "./fixtures/codexConversationSession.js";

const owner = { userId: "owner" };
const stranger = { userId: "stranger" };
// The application's authorization: each conversation belongs to its owner alone.
const authorize = ({ context }) => context?.userId === "owner";

// The parts of a bound native conversation a host supplies that these tests do not use.
function boundConversation(sessionId, engine, native, extra = {}) {
  return { sessionId, namespace: `bound-${sessionId}`, engine, runtime: { store: {} }, native,
    admission() {}, prepareInput: async input => input,
    read: async () => ({ threadId: `${sessionId}-thread`, configuration: { model: "native" }, turn: { active: false } }),
    readStream: async () => ({ messages: [] }),
    state: { read: async () => null, write: async () => {} },
    transcript: { history: async () => [], readConversationLog: async () => [], hasMessage: async () => false,
      writeUserMessage: async () => null },
    ...extra };
}

// A bound Claude conversation whose retained owner stops one task in its native turn.
function claudeConversation(stops) {
  const entry = { id: "claude-native", nativeTurn: { stopBackgroundTask: async taskId => {
    stops.push(["claude", taskId]);
    return { ok: true, stopped: true };
  } } };
  const nativeOwner = { acquire: async () => entry, snapshot: () => ({ active: false }),
    stopBackgroundTask: (selected, taskId) => selected.nativeTurn.stopBackgroundTask(taskId),
    closeSession: async () => ({ ok: true }), cancel: async () => ({ ok: true }) };
  return boundConversation("claude-one", "claude", { owner: nativeOwner, preparation: { cleanup: () => ({ application: {} }) } });
}

// A bound Codex conversation whose live provider runs one background command.
function codexConversation(published) {
  const provider = new CodexAppServerAgentProvider({}, { credentials: { assertCurrent() {} } });
  provider.client = { isOpen: () => true, close() {}, async request(method, params) {
    if (method === "thread/backgroundTerminals/list") {
      return { data: [{ processId: "process-watch", itemId: "watch", command: "npm run watch", cwd: "/work" }] };
    }
    assert.equal(method, "thread/backgroundTerminals/terminate");
    assert.deepEqual(params, { threadId: "codex-thread", processId: "process-watch" });
    return { terminated: true };
  } };
  provider.isAvailable = () => true;
  provider.publishNotification({ method: "item/started", params: { threadId: "codex-thread", turnId: "turn-1", item: {
    type: "commandExecution", id: "watch", command: "npm run watch", cwd: "/work", commandActions: [], status: "inProgress",
    source: "unifiedExecStartup", processId: "process-watch" } } });
  const runOwner = { notificationQueue: { captureDrain: () => async () => {} }, closeSession: async () => ({ ok: true }),
    publishBackgroundTasks(sessionId, live, threadId, nativeEvent) {
      published.push([sessionId, nativeEvent, live.readBackgroundTasks(threadId).tasks.map(task => [task.id, task.status])]);
    } };
  const providerOwner = { liveSessionProvider: namespace => namespace === "bound-codex-one" ? provider : null };
  return { provider, conversation: boundConversation("codex-one", "codex", { runOwner, providerOwner, preparation: { cleanup: () => ({}) } },
    { identity: { read: async () => "codex-thread" } }) };
}

test("a runtime stops one background task of the open conversation it names, through its engine", async t => {
  const stops = [];
  const published = [];
  const codex = codexConversation(published);
  const conversations = { "claude-one": claudeConversation(stops), "codex-one": codex.conversation };
  const runtime = createConversationRuntime({ authorize, host: { conversation: ({ id }) => conversations[id] } });
  t.after(async () => { codex.provider.close(); await runtime.close(); });
  const claude = await runtime.open({ id: "claude-one", context: owner });
  const opened = await runtime.open({ id: "codex-one", context: owner });
  assert.equal(claude.capabilities.backgroundTasks, true);
  assert.equal(opened.capabilities.backgroundTasks, true);

  assert.deepEqual(await runtime.stopPersistentConversationBackgroundTask({ conversationId: "claude-one", namespace: "bound-claude-one",
    taskId: "b0watch", context: owner }), { ok: true, stopped: true });
  assert.deepEqual(stops, [["claude", "b0watch"]]);

  assert.deepEqual(await runtime.stopPersistentConversationBackgroundTask({ conversationId: "codex-one", namespace: "bound-codex-one",
    taskId: "watch", context: owner }), { ok: true, stopped: true });
  assert.deepEqual(published, [["codex-one", "stop_requested", [["watch", "stopping"]]]]);
  await assert.rejects(runtime.stopPersistentConversationBackgroundTask({ conversationId: "codex-one", namespace: "bound-codex-one",
    taskId: "missing", context: owner }), { code: "codex_background_task_not_running", messageCode: "assistant.codex.backgroundTaskNotRunning" });
});

test("a runtime refuses to stop a background task for another person, before it looks for the conversation", async t => {
  const stops = [];
  const conversation = claudeConversation(stops);
  const runtime = createConversationRuntime({ authorize, host: { conversation: () => conversation } });
  t.after(() => runtime.close());
  await runtime.open({ id: "claude-one", context: owner });
  for (const conversationId of ["claude-one", "never-opened"]) {
    await assert.rejects(runtime.stopPersistentConversationBackgroundTask({ conversationId, namespace: "bound-claude-one",
      taskId: "b0watch", context: stranger }), { code: "conversation_forbidden", status: 403 });
  }
  assert.deepEqual(stops, []);
});

test("a runtime refuses to stop a background task of a conversation that is not open here", async t => {
  const runtime = createConversationRuntime({ authorize, host: { conversation: () => claudeConversation([]) } });
  t.after(() => runtime.close());
  await assert.rejects(runtime.stopPersistentConversationBackgroundTask({ conversationId: "claude-one", namespace: "bound-claude-one",
    taskId: "b0watch", context: owner }), { code: "conversation_background_task_unavailable", status: 409,
    messageCode: "assistant.conversation.backgroundTaskUnavailable" });
});

test("a runtime refuses to stop a background task in an engine without background tasks", async t => {
  const runtime = createConversationRuntime({ ...apiOptions(), engine: "api", defaultIntegrationId: "assistant", authorize,
    storage: createMemoryConversationStorage() });
  t.after(() => runtime.close());
  const conversation = await runtime.open({ id: "api-one", context: owner, configuration: { systemPrompt: "Answer.", integrationId: "assistant" } });
  assert.notEqual(conversation.capabilities.backgroundTasks, true);
  await assert.rejects(runtime.stopPersistentConversationBackgroundTask({ conversationId: "api-one", taskId: "anything", context: owner }),
    { code: "conversation_background_task_unsupported", status: 400, messageCode: "assistant.conversation.backgroundTaskUnsupported" });
});
