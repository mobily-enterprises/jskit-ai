import assert from "node:assert/strict";
import { test } from "node:test";
import { createCodexThreadStatus } from "../src/server/conversation/codexThreadStatus.js";
import { codexAppServerTurnState } from "../src/server/conversation/codexTurnState.js";

/**
 * Thread status over a session whose saved run tracks active turn-1 on thread-1, recording each turn its recovery
 * fails. `adoption` answers an attempt to adopt the turn Codex reports in its place.
 */
function threadStatus({ adoption = { processed: false, reason: "turn_changed" } } = {}) {
  const failed = [];
  const session = { sessionId: "session-1", agentRuns: [{ id: "codex_app_server", state: "active", providerStatus: "inProgress",
    providerThreadId: "thread-1", providerTurnId: "turn-1", events: [] }] };
  const owner = createCodexThreadStatus({
    journal: { turnResultWasProcessed: () => false, noteTurnReported() {}, turnIsUnstarted: () => false },
    settlement: { adoptSuccessorTurn: async () => adoption },
    recovery: {
      async stopTurnWithProviderFailure(sessionId, threadId, turnId, options) {
        failed.push({ sessionId, threadId, turnId, ...options });
        return { ok: true, processed: true };
      }
    },
    output: {},
    createRuntime: async () => ({ getSession: async () => structuredClone(session) }),
    turnState: (value) => codexAppServerTurnState(value),
    turnOutcomes: { SERVICE_RESTART: "service_restart" },
    debugLog() {},
    debugError: String
  });
  return { owner, failed };
}

const reconcile = (owner, provider, threadId = "thread-1") =>
  owner.reconcileThreadStatus("session-1", provider, threadId, { failUnconfirmedTrackedTurn: true, requireTrackedTurn: true });
const reading = (raw) => ({ readThreadStatus: async () => ({ raw }) });

test("a tracked turn the restarted server cannot confirm fails with the sentence for why, as a restart outcome", async () => {
  const cases = [
    [(owner) => reconcile(owner, reading({ status: { type: "idle" } }), "thread-2"),
      "Codex app-server resumed a different thread before this turn completed."],
    [(owner) => reconcile(owner, null), "Codex app-server could not confirm the active turn after restart."],
    [(owner) => reconcile(owner, { readThreadStatus: async () => { throw new Error("Thread read timed out."); } }), "Thread read timed out."],
    [(owner) => reconcile(owner, reading({})), "Codex app-server did not report the active turn status after restart."],
    [(owner) => reconcile(owner, reading({ status: { type: "active" }, turnId: "turn-2" })),
      "Codex app-server reported a different active turn after restart."]
  ];
  for (const [run, error] of cases) {
    const { owner, failed } = threadStatus();
    assert.deepEqual(await run(owner), { ok: true, processed: true });
    assert.deepEqual(failed, [{ sessionId: "session-1", threadId: "thread-1", turnId: "turn-1", error, outcome: "service_restart", status: "failed" }], error);
  }
});
