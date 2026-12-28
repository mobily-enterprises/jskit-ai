import assert from "node:assert/strict";
import test from "node:test";
import { createCodexDetachedConversation } from "../src/server/conversation/codexDetachedConversation.js";
import { createCodexHelperOwnershipError } from "../src/server/conversation/codexHelperExecution.js";

const account = `sha256:${"a".repeat(64)}`;
const otherAccount = `sha256:${"b".repeat(64)}`;

/**
 * One detached Helper turn's run over a Codex whose selected account reads `accounts` in turn (before and after the
 * turn), whose helper thread answers `answer`, and whose turn completes at once unless `pending`.
 */
function helperRun({ accounts = [account, account], answer = "The berth plan is ready.", pending = false, profileTimeoutMs = 100 } = {}) {
  const calls = [];
  const listeners = new Set();
  const readings = [...accounts];
  const provider = {
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    isAvailable: () => true,
    currentConnectionGeneration: () => 1,
    async currentRuntimeInfo() { return { accountIdentitySignature: readings.length > 1 ? readings.shift() : readings[0] }; },
    async readThread() { return { raw: { status: "idle", turns: [{ id: "helper-turn", status: "completed",
      items: answer ? [{ id: "answer", type: "agentMessage", phase: "final_answer", text: answer }] : [] }] } }; }
  };
  const notify = (method, params) => { for (const listener of [...listeners]) listener({ method, params: { threadId: "helper-thread", ...params } }); };
  const scopes = [];
  const { runDetachedCodexAppServerConversation } = createCodexDetachedConversation({
    conversationPreparation: {
      detached: () => ({ admission: { ok: true, release() { calls.push("release"); } }, prompt: "Summarise the berth plan.",
        execution: () => ({ helperPreparation: { kind: "helper" },
          validateOutput(text) { if (text.includes("secret")) throw new Error("The helper's answer broke its output rules."); },
          failure: (error, status) => Object.assign(error, { failedStatus: status }) }) })
    },
    codexAppServerConversationResult: (operation) => operation().catch((error) => ({ ok: false, error: error.message,
      ...(error.messageCode ? { messageCode: error.messageCode } : {}) })),
    codexAppServerConversationContext: async () => ({ provider, runtime: { stateRoot: "/srv/runtime" }, workdir: "/srv/work" }),
    helperLifecycle: {
      async prepareDetached(scope, preparation) {
        scopes.push({ scope, preparation });
        return {
          thread: { id: "helper-thread" },
          async dispatch() {
            notify("thread/tokenUsage/updated", { turnId: "helper-turn", tokenUsage: { last: { inputTokens: 40, outputTokens: 12 } } });
            return { delivery: { turn: { id: "helper-turn" } }, status: pending ? "inProgress" : "completed", turnId: "helper-turn" };
          },
          async discard() { calls.push("discard"); },
          async complete() { calls.push("complete"); }
        };
      }
    },
    helperOwnershipError: createCodexHelperOwnershipError({ applicationName: "Fixture", errorPrefix: "fixture_" })
  });
  const run = (input = {}) => runDetachedCodexAppServerConversation("session-1", { executionProfile: { profileId: "helper",
    limits: { timeoutMs: profileTimeoutMs } }, expectedAccountIdentitySignature: account, ...input });
  return { run, calls, scopes };
}

test("a detached Helper turn runs on its helper thread for the same account and reports what it read, wrote and used", async () => {
  const f = helperRun();
  assert.deepEqual(await f.run(), { ok: true, text: "The berth plan is ready.", threadId: "helper-thread", turnId: "helper-turn",
    inputCharacters: "Summarise the berth plan.".length, outputCharacters: "The berth plan is ready.".length,
    usage: { inputTokens: 40, outputTokens: 12 } });
  assert.deepEqual(f.calls, ["complete", "release"]);
  assert.deepEqual([f.scopes[0].scope.projectRuntimeRoot, f.scopes[0].scope.workdir, f.scopes[0].preparation], ["/srv/runtime", "/srv/work", { kind: "helper" }]);
});

test("a detached Helper turn is refused for an invalid or changed account, and its helper thread is discarded when the answer cannot be kept", async () => {
  const invalid = helperRun();
  assert.deepEqual(await invalid.run({ expectedAccountIdentitySignature: "account-1" }), { ok: false, messageCode: "assistant.codex.helperAccountIdentityInvalid",
    error: "The requested low-cost assistant account identity is invalid. Refresh the task and retry." });
  assert.deepEqual(invalid.scopes, [], "no helper thread is prepared");

  const before = helperRun({ accounts: [otherAccount] });
  assert.deepEqual(await before.run(), { ok: false, messageCode: "assistant.codex.helperAccountChangedBeforeRun",
    error: "The selected Codex account changed before low-cost assistant work could run. Retry the task with the current account." });
  assert.deepEqual(before.scopes, []);

  // The account changes while the turn runs: its answer belongs to no one and its thread is discarded.
  const during = helperRun({ accounts: [account, otherAccount] });
  assert.equal((await during.run()).messageCode, "assistant.codex.helperAccountChangedBeforeRun");
  assert.deepEqual(during.calls, ["discard", "release"]);

  const broken = helperRun({ answer: "The secret plan." });
  assert.deepEqual(await broken.run(), { ok: false, error: "The helper's answer broke its output rules." });
  assert.deepEqual(broken.calls, ["discard", "release"], "an answer that breaks its rules is not kept");
});

test("a detached Helper turn's time limit is the shorter of the one asked for and its profile's, and a timeout discards its thread", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  for (const [requested, limit] of [[50, 50], [500, 100], [0, 100]]) {
    const f = helperRun({ pending: true });
    let outcome = null;
    const running = f.run({ timeoutMs: requested }).then((value) => { outcome = value; });
    for (let step = 0; step < 5; step += 1) await flush();
    t.mock.timers.tick(limit - 1);
    await flush();
    assert.equal(outcome, null, `asked for ${requested} ms: still waiting before ${limit} ms`);
    t.mock.timers.tick(1);
    await running;
    assert.deepEqual(outcome, { ok: false, error: "Timed out waiting for Codex app-server response.", messageCode: "assistant.codex.responseTimeout" },
      `asked for ${requested} ms: times out at ${limit} ms`);
    assert.deepEqual(f.calls, ["discard", "release"]);
  }
});
