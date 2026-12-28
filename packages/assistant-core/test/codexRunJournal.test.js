import assert from "node:assert/strict";
import { test } from "node:test";
import { createCodexResultSettlement } from "../src/server/conversation/codexResultSettlement.js";
import { createCodexRunJournal } from "../src/server/conversation/codexRunJournal.js";
import { codexAppServerTurnState, normalizeCodexAppServerRunState } from "../src/server/conversation/codexTurnState.js";

/** One session's saved Codex run in memory, its journal and its result settlement, with every publication recorded. */
function journalFixture() {
  let run = null;
  const publications = [];
  const output = {
    finalizedTurns: new Set(),
    resultFinalizationKey: (sessionId, threadId, turnId) => `${sessionId}:${threadId}:${turnId}`,
    cleanupUntrackedTurn() {}
  };
  const runtime = {
    async getSession(sessionId) { return { sessionId, agentRuns: run ? [structuredClone(run)] : [] }; },
    store: {
      mutateSession: async (_sessionId, operation) => operation(),
      async writeAgentRunEvent(_sessionId, runId, { event, patch }) {
        run = { id: runId, ...run, ...structuredClone(patch), events: [...(run?.events || []), structuredClone(event)] };
        return structuredClone(run);
      }
    }
  };
  const journal = createCodexRunJournal({
    namespace: (sessionId) => sessionId,
    normalizeRunState: normalizeCodexAppServerRunState,
    turnState: (session) => codexAppServerTurnState(session),
    publish: async (sessionId, event) => { publications.push({ sessionId, reason: event.reason }); },
    output,
    messageIdPrefix: "codex:",
    sessionIdRequiredError: "A session ID is required.",
    turnAlreadyRunningError: "Codex is already working on this session.",
    errorPrefix: "app_"
  });
  const settlement = createCodexResultSettlement({ journal, output, createRuntime: async () => runtime,
    publish: async () => {}, debugLog() {}, debugError: (error) => String(error), turnState: (session) => codexAppServerTurnState(session) });
  return { journal, settlement, output, runtime, publications, setRun: (patch) => { run = { ...run, ...patch }; }, read: () => structuredClone(run) };
}

test("a second message start while a turn runs is refused with the running turn's identity", async () => {
  const f = journalFixture();
  const first = await f.journal.claimCodexAppServerMessageStart(f.runtime, "session-1", "request-1");
  assert.equal(first.claimed, true);
  assert.deepEqual(f.publications, [{ sessionId: "session-1", reason: "codex-app-server-turn-claimed" }]);
  f.setRun({ providerThreadId: "thread-1", providerTurnId: "turn-1" });
  const second = await f.journal.claimCodexAppServerMessageStart(f.runtime, "session-1", "request-2");
  assert.equal(second.claimed, false);
  assert.deepEqual(second.response.value, {
    ok: false,
    code: "app_agent_turn_already_running",
    error: "Codex is already working on this session.",
    operationOutcome: "agent_already_running",
    refreshRecommended: true,
    threadId: "thread-1",
    turnId: "turn-1"
  });
  assert.equal(f.read().outerTurnId, "request-1", "the running turn keeps its claim");
  assert.equal(f.publications.length, 1, "a refused claim publishes nothing");
  assert.deepEqual(await f.journal.claimCodexAppServerMessageStart(f.runtime, " ", "request-3"), {
    claimed: false, response: { value: { ok: false, error: "A session ID is required." } }
  });
});

test("a turn finalized without a processed response is recovered as finalized without its response", async () => {
  const f = journalFixture();
  await f.journal.claimCodexAppServerMessageStart(f.runtime, "session-1", "request-1");
  f.setRun({ state: "finalizing", providerThreadId: "thread-1", providerTurnId: "turn-1" });
  f.output.finalizedTurns.add("session-1:thread-1:turn-1");
  assert.deepEqual(await f.settlement.recoverFinalResponseBeforeOutcome("session-1", "thread-1", "turn-1", "completed"),
    { ok: true, processed: false, reason: "already_finalized_without_response" });
  f.setRun({ events: [...f.read().events, { kind: "codex-app-server-result-processed", providerThreadId: "thread-1", providerTurnId: "turn-1" }] });
  assert.deepEqual(await f.settlement.recoverFinalResponseBeforeOutcome("session-1", "thread-1", "turn-1", "completed"),
    { ok: true, processed: true, reason: "already_finalized" }, "a saved processed response keeps the finalized result");
});
