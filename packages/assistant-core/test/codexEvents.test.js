import assert from "node:assert/strict";
import test from "node:test";
import { codexAppServerNotificationError } from "../src/server/conversation/codexEvents.js";
import { codexAppServerContextRefreshReason, codexContextUsageFromNotification } from "@jskit-ai/assistant-core/server/codex-events";
import { codexAppServerProviderThreadAssistantSegments } from "../src/server/conversation/codexThreadSnapshot.js";
import { codexAppServerProviderTurnError } from "../src/server/conversation/codexThreadSnapshot.js";

test("phase-less Codex progress before tools does not become a final answer", () => {
  const items = [
    { type: "reasoning", id: "reasoning-1", content: ["Details"] },
    { type: "agentMessage", id: "progress-1", text: "Checking sources." },
    { type: "commandExecution", id: "tool-1" },
    { type: "agentMessage", id: "progress-2", text: "Comparing prices." },
    { type: "commandExecution", id: "tool-2" },
    { type: "reasoning", id: "reasoning-2", content: ["More details"] },
    { type: "agentMessage", id: "answer-1", text: "The answer." },
    { type: "agentMessage", id: "answer-2", text: "Supporting sources." }
  ];
  const segments = (status, count = items.length) => codexAppServerProviderThreadAssistantSegments({
    turns: [{ id: "turn", status, items: items.slice(0, count) }]
  }, "turn");
  assert.deepEqual(segments("inProgress"), []);
  assert.deepEqual(segments("failed", 5), [], "a failed tool cannot turn earlier progress into an answer");
  assert.deepEqual(segments("completed"), [
    { itemId: "answer-1", text: "The answer." },
    { itemId: "answer-2", text: "Supporting sources." }
  ]);
  assert.deepEqual(segments(undefined), segments("completed"), "saved history without status retains its trailing response");
});

test("explicit Codex finals remain independent across goal continuation and hooks", () => {
  assert.deepEqual(codexAppServerProviderThreadAssistantSegments({ turns: [{
    id: "turn", status: "inProgress", items: [
      { type: "agentMessage", id: "answer-1", phase: "final_answer", text: "First result." },
      { type: "hookPrompt", id: "hook" },
      { type: "agentMessage", id: "progress", phase: "commentary", text: "Continuing." },
      { type: "agentMessage", id: "answer-2", phase: "final_answer", text: "Second result." }
    ]
  }] }, "turn"), [
    { itemId: "answer-1", text: "First result." },
    { itemId: "answer-2", text: "Second result." }
  ]);
});

// A running app-server keeps the credentials it started with (Codex 0.163,
// local mock): once they are rejected after a sign-out or account switch, its
// turns end with these native errors, which say nothing about reconnecting.
test("a Codex turn whose OpenAI sign-in is gone asks the person to sign in again", () => {
  const signedOut = "Codex (OpenAI) isn't connected. Sign in to Codex, then send your message again.";
  for (const message of [
    "Your access token could not be refreshed because you have since logged out or signed in to another account. Please sign in again.",
    "unexpected status 401 Unauthorized: Incorrect API key provided, url: https://api.openai.com/v1/responses",
    "unexpected status 401 Unauthorized: unauthorized, url: https://chatgpt.com/backend-api/codex/responses"
  ]) {
    assert.equal(codexAppServerNotificationError({ method: "error", params: { error: { message } } }), signedOut);
    assert.equal(codexAppServerNotificationError({ method: "turn/completed",
      params: { turn: { status: "failed", error: { message } } } }), signedOut);
    assert.equal(codexAppServerProviderTurnError({ status: "failed", error: { message } }), signedOut);
  }
  // Another provider's rejected key and other failures keep their own text.
  for (const message of ["unexpected status 401 Unauthorized: invalid key, url: https://api.deepseek.com/v1/responses",
    "stream disconnected before completion: stream closed before response.completed"]) {
    assert.equal(codexAppServerNotificationError({ method: "error", params: { error: { message } } }), message);
  }
});

test("a Codex token usage notification gives the turn's context use only when every count is whole and consistent", () => {
  const usage = (tokenUsage, params = {}) => ({ method: "thread/tokenUsage/updated",
    params: { threadId: "thread-1", turnId: "turn-1", tokenUsage: { modelContextWindow: 200000,
      last: { totalTokens: 50000, inputTokens: 40000 }, total: { totalTokens: 90000 }, ...tokenUsage }, ...params } });
  const read = codexContextUsageFromNotification(usage({}));
  assert.deepEqual(read, { cumulativeTokens: 90000, inputTokens: 40000, threadId: "thread-1", turnId: "turn-1", usedTokens: 50000, windowTokens: 200000 });
  assert.equal(Object.isFrozen(read), true);
  assert.deepEqual(codexContextUsageFromNotification(usage({ modelContextWindow: "200000", last: { totalTokens: "50000", inputTokens: 0 },
    total: { totalTokens: 50000 } })), { cumulativeTokens: 50000, inputTokens: 0, threadId: "thread-1", turnId: "turn-1", usedTokens: 50000,
    windowTokens: 200000 }, "whole counts sent as text and a context as full as the turn's own use are read");
  for (const [label, notification] of [
    ["another method", { ...usage({}), method: "thread/tokenUsage" }],
    ["no thread", usage({}, { threadId: " " })],
    ["no turn", usage({}, { turnId: undefined })],
    ["more used than the window holds", usage({ last: { totalTokens: 200001, inputTokens: 10 } })],
    ["more input than used", usage({ last: { totalTokens: 50000, inputTokens: 50001 } })],
    ["less in total than this turn used", usage({ total: { totalTokens: 49999 } })],
    ["no window", usage({ modelContextWindow: 0 })],
    ["a negative count", usage({ last: { totalTokens: -1, inputTokens: 0 } })],
    ["a fractional count", usage({ last: { totalTokens: 50000.5, inputTokens: 1 } })],
    ["a missing count", usage({ last: { totalTokens: 50000 } })],
    ["an empty count", usage({ total: { totalTokens: "" } })],
    ["no usage at all", { method: "thread/tokenUsage/updated" }],
    ["nothing", undefined]
  ]) {
    assert.equal(codexContextUsageFromNotification(notification), null, label);
  }
});

test("a Codex compaction or refresh signal, in any of its shapes, names why the context must be read again", () => {
  for (const [notification, reason] of [
    [{ method: "item/completed", params: { item: { type: "contextCompaction", id: "compact-1" } } }, "context_compacted"],
    [{ method: "thread/compacted", params: {} }, "context_compacted"],
    [{ method: "codex/event", params: { msg: { type: "context-compacted" } } }, "context_compacted"],
    [{ method: "codex/event", params: { msg: { type: "notice", payload: { type: "conversation_truncated" } } } }, "context_compacted"],
    [{ method: "codex/event", params: { event: { type: "notice", reason: "Truncated-Thread" } } }, "context_compacted"],
    [{ method: "codex/event", params: { msg: { type: "context/refresh/required" } } }, "context_refresh_required"],
    [{ method: "codex/event", params: { msg: { type: "notice", payload: { status: "context_refresh_pending" } } } }, "context_refresh_required"],
    [{ method: "item/completed", params: { item: { type: "agentMessage", text: "The context was compacted." } } }, ""],
    [{ method: "turn/completed", params: { turn: { id: "turn-1", status: "completed" } } }, ""],
    [{}, ""]
  ]) {
    assert.equal(codexAppServerContextRefreshReason(notification), reason, JSON.stringify(notification));
  }
});
