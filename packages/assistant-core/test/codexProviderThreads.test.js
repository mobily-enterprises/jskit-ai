import assert from "node:assert/strict";
import { test } from "node:test";
import { CodexAppServerAgentProvider } from "../src/server/conversation/codexProvider.js";
import { inspectCodexAppServerMessageAdmission, retireCodexConversationHistory } from "../src/server/conversation/codexProviderThreads.js";

/** A provider connected to a client that answers each request with `answer(method, params)`. */
function connectedProvider(t, answer, configuration = {}) {
  const provider = new CodexAppServerAgentProvider({}, { credentials: { assertCurrent() {} }, configuration });
  t.after(() => provider.close());
  const requests = [];
  provider.client = { isOpen: () => true, close() {}, subscribe: () => () => {},
    async request(method, params) {
      requests.push({ method, params });
      return answer(method, params);
    } };
  return { provider, requests };
}

test("a persistent thread Codex starts with legacy history is refused; an ephemeral helper's legacy thread is accepted", async (t) => {
  const { provider, requests } = connectedProvider(t, (method) => {
    assert.equal(method, "thread/start");
    return { thread: { id: "thread-1", historyMode: "legacy" } };
  }, { errorPrefix: "app_" });
  await assert.rejects(provider.startThread({ cwd: "/work" }), {
    code: "app_codex_history_unsupported",
    messageCode: "assistant.codex.paginatedConversationHistoryMissing",
    message: "Codex did not create the required paginated conversation history. Update Codex before starting a conversation."
  });
  assert.equal(requests[0].params.historyMode, "paginated", "a persistent thread asks for paginated history");
  const started = await provider.startThread({ cwd: "/work", ephemeral: true });
  assert.equal(started.id, "thread-1");
  assert.equal("historyMode" in requests[1].params, false, "an ephemeral thread asks for no history mode");
  assert.deepEqual(requests.map(({ method }) => method), ["thread/start", "thread/start"], "no history is initialised for either");
});

test("a Codex goal is refused without an objective or with a token budget that is not a positive whole number", async (t) => {
  const { provider, requests } = connectedProvider(t, () => ({}));
  const refusal = { name: "TypeError", message: "A Codex goal requires an objective and an optional positive token budget." };
  await assert.rejects(provider.setGoal("thread-1", { objective: "  " }), refusal);
  await assert.rejects(provider.setGoal("thread-1", {}), refusal);
  await assert.rejects(provider.setGoal("thread-1", { objective: "Ship", tokenBudget: 0 }), refusal);
  await assert.rejects(provider.setGoal("thread-1", { objective: "Ship", tokenBudget: 1.5 }), refusal);
  await assert.rejects(provider.setGoalStatus("thread-1", "complete"), { name: "TypeError", message: "Invalid Codex goal status." });
  assert.deepEqual(requests, [], "nothing refused reaches Codex");
  await provider.setGoal("thread-1", { objective: " Ship ", tokenBudget: 500 });
  await provider.setGoalStatus("thread-1", "paused");
  assert.deepEqual(requests, [
    { method: "thread/goal/set", params: { threadId: "thread-1", objective: "Ship", status: "active", tokenBudget: 500 } },
    { method: "thread/goal/set", params: { threadId: "thread-1", status: "paused" } }
  ]);
});

test("a message is admitted only when a user message of the thread carries its client id", async () => {
  const reading = (turns) => ({ readThread: async () => ({ raw: { id: "thread-1", turns } }) });
  assert.deepEqual(await inspectCodexAppServerMessageAdmission({ provider: reading([
    { id: "turn-1", items: [{ type: "userMessage", clientId: "other" }] },
    { id: "turn-2", items: [{ type: "agentMessage", text: "hi" }, { type: "userMessage", clientId: "msg-1" }] }
  ]), threadId: "thread-1", messageId: "msg-1" }), { ok: true, admission: "accepted", messageId: "msg-1", threadId: "thread-1", turnId: "turn-2" });
  assert.deepEqual(await inspectCodexAppServerMessageAdmission({ provider: reading([
    { id: "turn-1", items: [{ type: "agentMessage", text: "hi", clientId: "msg-1" }] }
  ]), threadId: "thread-1", messageId: "msg-1" }), { ok: true, admission: "unknown", messageId: "msg-1", threadId: "thread-1", turnId: "" },
  "an assistant item carrying the id does not admit the message");
  assert.deepEqual(await inspectCodexAppServerMessageAdmission({
    provider: { readThread: async () => { throw new Error("connection lost"); } }, threadId: "thread-1", messageId: "msg-1"
  }), { ok: true, admission: "unknown", messageId: "msg-1", threadId: "thread-1" });
});

const BINDING = Object.freeze({ conversationId: "thread-1", workdir: "/work" });

/** A provider whose thread-1 reads as `thread`, with no descendants, recording any export or deletion. */
function retiringProvider(thread) {
  const removed = [];
  const provider = {
    listThreadDescendants: async () => [],
    readThreadStatus: async (id) => ({ raw: { id, cwd: "/work", status: { type: "idle" }, historyMode: "paginated", ...thread } }),
    nativeThreadExists: async () => assert.fail("the thread was read"),
    exportThreadHistory: async () => assert.fail("a refused retirement exports nothing"),
    deleteThread: async (id) => { removed.push(id); }
  };
  return { provider, removed };
}

test("Codex retirement refuses legacy history, an unsafe rollout path and a family that is not idle, deleting nothing", async () => {
  const options = { toolHomeSource: "/home/person", beforeDelete: async () => assert.fail("nothing is preserved"), errorPrefix: "app_" };
  const cases = [
    [{ historyMode: "legacy" }, {
      code: "app_codex_paginated_history_required",
      message: "Codex native retirement requires paginated history. This unsupported conversation needs operator cleanup."
    }],
    [{ path: "/home/person/.codex/other/rollout.jsonl" }, { message: "Codex returned an unsafe or unknown rollout path." }],
    [{ path: "/home/person/.codex/sessions/../../escape/rollout.jsonl" }, { message: "Codex returned an unsafe or unknown rollout path." }],
    [{ path: "/home/person/.codex/sessions/2026/rollout.txt" }, { message: "Codex returned an unsafe or unknown rollout path." }],
    [{ path: "sessions/rollout.jsonl" }, { message: "Codex returned an unsafe or unknown rollout path." }],
    [{ status: { type: "active" } }, { message: "Codex retirement requires an idle native family in the exact saved directory." }],
    [{ cwd: "/elsewhere" }, { message: "Codex retirement requires an idle native family in the exact saved directory." }]
  ];
  for (const [thread, refusal] of cases) {
    const { provider, removed } = retiringProvider(thread);
    await assert.rejects(retireCodexConversationHistory(provider, BINDING, options), refusal, JSON.stringify(thread));
    assert.deepEqual(removed, [], JSON.stringify(thread));
  }
});
