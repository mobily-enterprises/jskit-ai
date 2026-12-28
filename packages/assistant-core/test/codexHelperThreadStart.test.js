import assert from "node:assert/strict";
import test from "node:test";
import { createCodexHelperOwnershipError, prepareDetachedCodexHelperThread } from "../src/server/conversation/codexHelperExecution.js";

/**
 * A new helper thread's start as one detached Helper turn prepares it: `start` is what Codex answers, `remember` what
 * saving its record does, and `deleteThread` what deleting it does. The ledger keeps every record saved.
 */
async function startHelper({ start, remember = async (record) => record, deleteThread = async () => ({}) }) {
  const ledger = [];
  const deleted = [];
  const owner = {
    withProjectOperation: async (_root, operation) => operation(),
    async remember(record) { const saved = await remember(record); ledger.push(record.lifecycle); return saved; },
    ownershipError: createCodexHelperOwnershipError({ applicationName: "Fixture", errorPrefix: "fixture_" })
  };
  const provider = { async deleteThread(threadId) { deleted.push(threadId); return deleteThread(threadId); } };
  const preparation = { isolation: { start } };
  const result = await prepareDetachedCodexHelperThread(owner, { executionProfile: {}, projectRuntimeRoot: "/srv/project", provider,
    sessionId: "session-1", workdir: "/srv/project/source" }, preparation, { applicationName: "Fixture" }).then(
    (value) => ({ value }), (error) => ({ error }));
  return { ...result, ledger, deleted };
}

const started = async () => ({ thread: { id: "helper-thread" } });

test("a new helper thread whose record cannot be saved is deleted, and the save's failure is reported", async () => {
  const saveFailure = new Error("The disk is full.");
  const { error, ledger, deleted } = await startHelper({ start: started, remember: async () => { throw saveFailure; } });
  assert.equal(error, saveFailure);
  assert.deepEqual(deleted, ["helper-thread"], "Codex keeps no thread the application does not own");
  assert.deepEqual(ledger, []);
});

test("a new helper thread that can be neither saved nor deleted is an ownership refusal carrying both failures", async () => {
  const saveFailure = new Error("The disk is full.");
  const { error, deleted } = await startHelper({ start: started, remember: async () => { throw saveFailure; },
    deleteThread: async () => { throw new Error("Codex is unreachable."); } });
  assert.deepEqual(deleted, ["helper-thread"]);
  assert.equal(error.message, "Fixture could not persist or retire a newly created low-cost assistant thread.");
  assert.deepEqual([error.status, error.code, error.retryable], [409, "fixture_codex_helper_ownership_blocked", true]);
  assert.deepEqual(error.details, { cleanupError: "Codex is unreachable.", ledgerError: "The disk is full.", sessionId: "session-1",
    threadId: "helper-thread", retryable: true });
  assert.equal(error.cause, saveFailure);

  const unconfirmed = await startHelper({ start: started, remember: async () => { throw saveFailure; }, deleteThread: async () => null });
  assert.equal(unconfirmed.error.details.cleanupError, "Codex app-server returned an invalid thread deletion result.",
    "a deletion Codex does not confirm is a failed deletion");
});

test("a helper thread whose isolation failed after Codex made it is saved as needing cleanup before the failure is reported", async () => {
  const isolationFailure = Object.assign(new Error("The helper's tools changed during startup."),
    { codexAppServerHelperThreadCleanupRequired: true, codexAppServerHelperThreadId: " leaked-thread " });
  const remembered = [];
  const { error, ledger, deleted } = await startHelper({ start: async () => { throw isolationFailure; },
    remember: async (record) => { remembered.push(record); return record; } });
  assert.equal(error, isolationFailure);
  assert.deepEqual(ledger, ["cleanup_required"]);
  assert.deepEqual([remembered[0].threadId, remembered[0].sessionId, remembered[0].workdir], ["leaked-thread", "session-1", "/srv/project/source"]);
  assert.deepEqual(deleted, [], "its cleanup is left to the record");

  const plain = await startHelper({ start: async () => { throw new Error("Codex refused the thread."); } });
  assert.deepEqual([plain.error.message, plain.ledger], ["Codex refused the thread.", []], "a failure before any thread exists saves nothing");
  const anonymous = await startHelper({ start: async () => ({ thread: {} }) });
  assert.deepEqual([anonymous.error.message, anonymous.ledger], ["Codex app-server did not return a helper thread id.", []]);
});
