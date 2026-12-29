import assert from "node:assert/strict";
import test from "node:test";
import { createCodexConversationCommands } from "../src/server/conversation/codexConversations.js";
import { createCodexHelperOwnershipError } from "../src/server/conversation/codexHelperExecution.js";

const turnOutcomes = { USER_CANCELLED: "user_cancelled", INTERRUPTED: "interrupted", SERVICE_RESTART: "service_restart" };

/** A host's Codex conversation commands over `provider`, whose failures it reports as the host does: their words and codes. */
function conversations(provider, preparation = {}) {
  const listeners = new Set();
  Object.assign(provider, {
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    isAvailable: () => true,
    currentConnectionGeneration: () => 1
  });
  const commands = createCodexConversationCommands({
    async checkpoint() {},
    isClosing: () => false, captureContext: () => null, runInContext: (_context, operation) => operation(),
    errorPrefix: "fixture_",
    helperOwnershipError: createCodexHelperOwnershipError({ applicationName: "Fixture", errorPrefix: "fixture_" }),
    conversationPreparation: {
      async context() { return { result: { provider } }; },
      execution: () => ({}),
      expired: (conversationId) => ({ conversationId, status: "expired", error: "The temporary conversation ended." }),
      failure: (error) => ({ ok: false, failed: error.message, ...(error.code ? { code: error.code } : {}),
        ...(error.messageCode ? { messageCode: error.messageCode } : {}) }),
      control: () => ({ admission: { release() {} }, threadId: "thread", turnId: "", unavailable: () => null }),
      ...preparation
    },
    namespace: (sessionId) => sessionId,
    providerSessions: { owner: { providers: new Map([["provider", provider]]), holdProvider: () => () => {} } },
    turnOutcomes
  });
  const emit = (notification) => listeners.forEach((listener) => listener(notification));
  return { commands, emit };
}

test("a Codex conversation command missing what it needs, or for a temporary conversation that ended, is refused with its code", async () => {
  const { commands } = conversations({});
  const turnInput = { code: "fixture_agent_conversation_turn_input_required", error: "Assistant conversation turns require a conversation and message.", ok: false };
  assert.deepEqual(await commands.startCodexAppServerConversationTurn("session", { message: "Check berth 7." }), turnInput);
  assert.deepEqual(await commands.startCodexAppServerConversationTurn("session", { conversationId: "thread", message: "   " }), turnInput);
  assert.deepEqual(await commands.startCodexAppServerConversationTurn("session", { conversationId: "thread", message: "Check berth 7.", ephemeral: true }),
    { conversationId: "thread", status: "expired", error: "The temporary conversation ended.", code: "fixture_temporary_conversation_expired", ok: false });
  assert.deepEqual(await commands.readCodexAppServerConversation("session", { conversationId: " " }),
    { code: "fixture_agent_conversation_id_required", error: "Assistant conversation id is required.", ok: false });
  const runRequired = { code: "fixture_agent_conversation_run_required", error: "Waiting for an assistant conversation requires conversation and run ids.", ok: false };
  assert.deepEqual(await commands.waitForCodexAppServerConversationTurn("session", { conversationId: "thread" }), runRequired);
  assert.deepEqual(await commands.waitForCodexAppServerConversationTurn("session", { runId: "turn-1" }), runRequired);
});

test("waiting on a scoped helper turn that is not the one running, or has no completion, is refused", async () => {
  const provider = {};
  const { commands } = conversations(provider);
  const state = commands.observeCodexConversation("session", "thread", provider);
  Object.assign(state, { executionProfile: { profileId: "helper" }, runId: "turn-2", completion: Promise.resolve({ status: "completed" }) });
  const unavailable = { ok: false, failed: "The scoped helper turn is unavailable." };
  assert.deepEqual(await commands.waitForCodexAppServerConversationTurn("session", { conversationId: "thread", runId: "turn-1" }, { assistantScope: {} }),
    unavailable, "another turn of the helper");
  state.runId = "turn-1";
  state.completion = null;
  assert.deepEqual(await commands.waitForCodexAppServerConversationTurn("session", { conversationId: "thread", runId: "turn-1" }, { assistantScope: {} }),
    unavailable, "a turn with no completion to wait for");
  state.completion = Promise.resolve({ status: "completed", text: "Done." });
  assert.deepEqual(await commands.waitForCodexAppServerConversationTurn("session", { conversationId: "thread", runId: "turn-1" }, { assistantScope: {} }),
    { status: "completed", text: "Done.", conversationId: "thread", ok: true, runId: "turn-1" });
});

test("a saved conversation in a Codex history format that cannot be read page by page asks for a fresh conversation", async () => {
  const provider = { readThreadStatus: async () => ({ raw: { historyMode: "legacy", status: { type: "idle" } } }),
    readThreadTurns: async () => assert.fail("no history is read") };
  const { commands } = conversations(provider);
  await assert.rejects(commands.readPersistentCodexConversation("session", { conversationId: "thread" }, { provider }), {
    code: "fixture_codex_history_unsupported", message: "This conversation uses an unsupported Codex history format. Start a fresh conversation.",
    messageCode: "assistant.codex.historyFormatStartFresh", messageParams: {} });
});

test("a temporary conversation refuses a second message while it works, and a turn Codex accepts without its id", async () => {
  const sent = [];
  const provider = { async sendTurn(threadId, input) { sent.push([threadId, input]); return {}; } };
  const { commands, emit } = conversations(provider);
  commands.observeCodexConversation("session", "thread", provider);
  emit({ method: "turn/started", params: { threadId: "thread", turn: { id: "turn-1", status: "inProgress" } } });
  assert.deepEqual(await commands.startCodexAppServerConversationTurn("session", { conversationId: "thread", message: "And the crew list." }), {
    code: "fixture_temporary_conversation_turn_active", error: "Temporary AI is already working on this conversation.",
    messageCode: "assistant.codex.temporaryConversationBusy", messageParams: {}, ok: false });
  assert.deepEqual(sent, [], "a busy conversation sends nothing");

  emit({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn-1", status: "completed" } } });
  assert.deepEqual(await commands.startCodexAppServerConversationTurn("session", { conversationId: "thread", message: "And the crew list." }),
    { ok: false, failed: "Codex app-server accepted a conversation turn without returning its id." });
  assert.deepEqual(sent, [["thread", ["And the crew list."]]]);
});

test("a helper turn past its deadline whose Stop Codex does not confirm says Stop must be retried before the helper is reused", async () => {
  const account = `sha256:${"a".repeat(64)}`;
  const interrupts = [];
  const provider = {
    currentRuntimeInfo: async () => ({ accountIdentitySignature: account }),
    sendTurn: async () => ({ id: "helper-turn", status: "inProgress" }),
    async interruptTurn(threadId, turnId) { interrupts.push([threadId, turnId]); throw new Error("Codex did not answer the interrupt."); }
  };
  const { commands } = conversations(provider, {
    // The helper's own deadline is 1 ms, so it has passed by the time the turn is accepted.
    execution: () => ({ executionProfile: { limits: { timeoutMs: 1 } },
      prepareTurn: () => ({ executionProfile: {}, input: ["Summarise."], turnSettings: (cwd) => ({ cwd }) }) }),
    isolation: { executionContext: async () => ({ cwd: "/srv/helper" }) }
  });
  const state = commands.observeCodexConversation("session", "helper-thread", provider);
  const started = await commands.startCodexAppServerConversationTurn("session", { conversationId: "helper-thread", message: "Summarise." });
  assert.deepEqual(started, { conversationId: "helper-thread", messageId: "", ok: true, runId: "helper-turn", status: "inProgress" });
  const stopUnconfirmed = "The helper deadline ended, but Stop could not be confirmed. Retry Stop before reusing this helper.";
  await assert.rejects(state.completion, { message: stopUnconfirmed });
  assert.deepEqual(interrupts, [["helper-thread", "helper-turn"]]);
  assert.equal(state.error, stopUnconfirmed);
  assert.equal(state.status, "inProgress", "a turn whose stop is unconfirmed is never reported as ended");
});

test("a scoped helper turn whose Codex account changes before it completes is refused for ownership and returns none of its output", async () => {
  let account = `sha256:${"a".repeat(64)}`;
  const projected = [];
  const provider = {
    currentRuntimeInfo: async () => ({ accountIdentitySignature: account }),
    sendTurn: async () => ({ id: "helper-turn", status: "inProgress" })
  };
  const { commands, emit } = conversations(provider, {
    execution: () => ({ executionProfile: { limits: { timeoutMs: 60_000 } },
      prepareTurn: () => ({ executionProfile: {}, input: ["Summarise."], turnSettings: (cwd) => ({ cwd }) }),
      projectResult(result) { projected.push(result); return { message: result.text, rawText: result.text }; } }),
    isolation: { start: async () => ({ thread: { id: "helper-thread" } }), executionContext: async () => ({ cwd: "/srv/helper" }) }
  });
  assert.deepEqual(await commands.createCodexAppServerConversation("session", { ephemeral: true }),
    { conversationId: "helper-thread", ok: true, status: "ready" });
  const state = commands.codexAppServerConversation("session", "helper-thread");
  assert.deepEqual(await commands.startCodexAppServerConversationTurn("session", { conversationId: "helper-thread", message: "Summarise.", ephemeral: true }),
    { conversationId: "helper-thread", messageId: "", ok: true, runId: "helper-turn", status: "inProgress" });

  account = `sha256:${"b".repeat(64)}`;
  emit({ method: "item/completed", params: { threadId: "helper-thread", turnId: "helper-turn",
    item: { id: "answer", type: "agentMessage", phase: "final_answer", text: "Berth 7 is clear." } } });
  emit({ method: "turn/completed", params: { threadId: "helper-thread", turn: { id: "helper-turn", status: "completed" } } });

  const accountChanged = "The selected Codex account changed before low-cost assistant work could run. Retry the task with the current account.";
  assert.deepEqual(await commands.waitForCodexAppServerConversationTurn("session", { conversationId: "helper-thread", runId: "helper-turn" }, { assistantScope: {} }), {
    ok: false, failed: accountChanged, code: "fixture_codex_helper_ownership_blocked", messageCode: "assistant.codex.helperAccountChangedBeforeRun" });
  assert.deepEqual(projected, [], "the helper's output is never projected");
  assert.equal(state.message, "", "the conversation holds none of the helper's output");
  assert.equal(state.rawText, "");
  assert.equal(state.status, "failed");
  assert.equal(state.error, accountChanged);
});

test("deleting a detached conversation through a Codex that cannot delete threads is refused as unavailable", async () => {
  const { commands } = conversations({});
  assert.deepEqual(await commands.deleteDetachedCodexAppServerConversationThread("session", { conversationId: "thread" }), {
    code: "fixture_codex_detached_thread_delete_unavailable", error: "Codex app-server thread deletion is not available.",
    messageCode: "assistant.codex.threadDeleteUnavailable", messageParams: {}, ok: false, statusCode: 409, threadId: "thread" });
});

test("a detached Codex run that carries an executionProfile is refused, naming scoped turns, and starts no thread and writes nothing", async () => {
  const requests = [];
  const writes = [];
  const provider = {
    async startThread(settings) { requests.push(["thread/start", settings]); return { id: "thread" }; },
    async resumeThread(threadId) { requests.push(["thread/resume", threadId]); return { id: threadId }; },
    async sendTurn(threadId) { requests.push(["turn/start", threadId]); return { id: "turn-1" }; }
  };
  const { commands } = conversations(provider, {
    detached() {
      writes.push("detached admission");
      return { admission: { ok: true, release() {} }, prompt: "Summarise.", execution: () => ({}) };
    }
  });
  const removed = {
    ok: false,
    failed: "Detached Codex helper turns were removed. Run a helper as a scoped turn (runScopedTurn).",
    code: "fixture_codex_detached_helper_removed",
    messageCode: "assistant.codex.detachedHelperRemoved"
  };
  assert.deepEqual(await commands.runDetachedCodexAppServerConversation("session", {
    executionProfile: { profileId: "helper", limits: { timeoutMs: 1000 } }, message: "Summarise."
  }), removed);
  assert.deepEqual(await commands.runDetachedCodexAppServerConversation("session", { executionProfile: "helper", message: "Summarise." }),
    removed, "any executionProfile value is refused");
  assert.deepEqual(requests, [], "the stand-in app-server receives no thread/start, resume or turn");
  assert.deepEqual(writes, [], "nothing is admitted or written");
});
