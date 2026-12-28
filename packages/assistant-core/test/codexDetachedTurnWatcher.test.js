import assert from "node:assert/strict";
import test from "node:test";
import { createCodexAppServerDetachedTurnWatcher } from "../src/server/conversation/codexDetachedTurn.js";

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** A Codex app-server whose thread holds `items` for turn-1 and whose notifications the test sends. */
function codex({ items = [], status = "idle" } = {}) {
  const listeners = new Set();
  const provider = {
    generation: 1,
    available: true,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async readThread() { return { raw: { status: provider.status, turns: [{ id: "turn-1", status: "completed", items: provider.items }] } }; },
    isAvailable: () => provider.available,
    currentConnectionGeneration: () => provider.generation,
    items,
    status,
    listeners,
    notify(method, params) { for (const listener of [...listeners]) listener({ method, params: { threadId: "thread-1", ...params } }); }
  };
  return provider;
}

const completed = (provider) => provider.notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
const finalAnswer = (provider, text) => provider.notify("item/completed",
  { turnId: "turn-1", item: { id: "answer", type: "agentMessage", phase: "final_answer", text } });

test("a detached turn's result carries its last whole token counts, dropping counts that are not whole and non-negative", async () => {
  const provider = codex();
  const watcher = createCodexAppServerDetachedTurnWatcher(provider, "thread-1", { includeThreadHistory: false });
  watcher.setTurnId("turn-1");
  const result = watcher.wait();
  provider.notify("thread/tokenUsage/updated", { turnId: "turn-1", tokenUsage: { inputTokens: 3, outputTokens: 1 } });
  provider.notify("thread/tokenUsage/updated", { turnId: "turn-1", tokenUsage: {
    last: { inputTokens: 1200, cachedInputTokens: 800, cacheWriteInputTokens: "40", outputTokens: 90, reasoningOutputTokens: -5, totalTokens: 1290.5 },
    total: { inputTokens: 99999, outputTokens: 99999 } } });
  provider.notify("thread/tokenUsage/updated", { turnId: "turn-1", tokenUsage: { last: { inputTokens: "many" } } });
  provider.notify("thread/tokenUsage/updated", { turnId: "another-turn", tokenUsage: { last: { inputTokens: 1 } } });
  finalAnswer(provider, "Done.");
  completed(provider);
  const { usage, ...answer } = await result;
  assert.deepEqual(answer, { status: "completed", text: "Done.", threadId: "thread-1", turnId: "turn-1" });
  assert.deepEqual(usage, { inputTokens: 1200, cachedInputTokens: 800, cacheWriteInputTokens: 40, outputTokens: 90 },
    "this turn's own counts, not the thread's total, and an update with nothing usable keeps the last one");
  assert.equal(Object.isFrozen(usage), true);
  assert.equal(provider.listeners.size, 0, "a settled watcher stops listening");
  await assert.rejects(watcher.wait(), { message: "Codex app-server detached turn watcher was already settled." });
});

test("a turn that completes with no answer fails after a short grace for its details, unless its final answer arrives within it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [status, message] of [
    ["idle", "Codex app-server completed without producing an assistant response."],
    ["systemError", "Codex app-server thread entered a system error before producing an assistant response."]
  ]) {
    const provider = codex({ status });
    const watcher = createCodexAppServerDetachedTurnWatcher(provider, "thread-1");
    watcher.setTurnId("turn-1");
    let outcome = "waiting";
    const result = watcher.wait().then(() => { outcome = "answered"; }, (error) => { outcome = error.message; });
    completed(provider);
    await flush();
    t.mock.timers.tick(499);
    await flush();
    assert.equal(outcome, "waiting", `${status}: the details may still arrive`);
    t.mock.timers.tick(1);
    await result;
    assert.equal(outcome, message);
  }

  const provider = codex();
  const watcher = createCodexAppServerDetachedTurnWatcher(provider, "thread-1");
  watcher.setTurnId("turn-1");
  const result = watcher.wait();
  completed(provider);
  await flush();
  t.mock.timers.tick(400);
  finalAnswer(provider, "The late answer.");
  await flush();
  t.mock.timers.tick(500);
  assert.deepEqual(await result, { status: "completed", text: "The late answer.", threadId: "thread-1", turnId: "turn-1", usage: null },
    "an answer within the grace is the turn's result");
});

test("an untimed detached turn fails once Codex becomes unavailable or reconnects, checked every second", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  for (const lose of [(provider) => { provider.available = false; }, (provider) => { provider.generation = 2; }]) {
    const provider = codex();
    const watcher = createCodexAppServerDetachedTurnWatcher(provider, "thread-1", { timeoutMs: 0 });
    watcher.setTurnId("turn-1");
    let outcome = null;
    const result = watcher.wait().then(() => { outcome = "answered"; }, (error) => { outcome = error; });
    t.mock.timers.tick(5000);
    await flush();
    assert.equal(outcome, null, "a connected Codex may work as long as it needs");
    lose(provider);
    t.mock.timers.tick(999);
    await flush();
    assert.equal(outcome, null);
    t.mock.timers.tick(1);
    await result;
    assert.equal(outcome.message, "Connection to Codex was lost while the temporary AI was working.");
    assert.deepEqual([outcome.messageCode, outcome.messageParams], ["assistant.codex.temporaryConnectionLost", {}]);
    assert.equal(provider.listeners.size, 0);
  }
});
