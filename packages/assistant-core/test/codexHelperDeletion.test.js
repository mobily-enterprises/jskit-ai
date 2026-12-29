import assert from "node:assert/strict";
import test from "node:test";
import { codexAppServerThreadHasReadableHistory, deleteCodexAppServerThread } from "../src/server/conversation/codexProviderThreads.js";

function invalidRequest(method) {
  return Object.assign(new Error(`${method} rejected`), { code: -32600, method });
}

test("the original readable-history classifier preserves normalization and unrelated errors", async () => {
  const calls = [];
  assert.equal(await codexAppServerThreadHasReadableHistory({
    async readThread(id) { calls.push(id); return { turns: [] }; }
  }, " helper-thread "), true);
  assert.deepEqual(calls, ["helper-thread"]);
  assert.equal(await codexAppServerThreadHasReadableHistory({
    async readThread() { throw invalidRequest("thread/read"); }
  }, "helper-thread"), false);
  const failure = invalidRequest("thread/resume");
  await assert.rejects(codexAppServerThreadHasReadableHistory({
    async readThread() { throw failure; }
  }, "helper-thread"), error => error === failure);
});

test("direct native deletion validates its result without interrupting or reading history", async () => {
  const calls = [];
  const deleted = { id: "helper-thread" };
  const provider = {
    async deleteThread(threadId) { calls.push(threadId); return deleted; },
    async interruptTurn() { assert.fail("Compensation has no active turn to interrupt"); },
    async readThread() { assert.fail("Direct deletion does not substitute an absence proof"); }
  };
  assert.equal(await deleteCodexAppServerThread({ provider, threadId: "helper-thread" }), deleted);
  assert.deepEqual(calls, ["helper-thread"]);
  for (const value of [undefined, null, [], false]) {
    await assert.rejects(deleteCodexAppServerThread({
      provider: { ...provider, async deleteThread() { return value; } }, threadId: "helper-thread"
    }), { message: "Codex app-server returned an invalid thread deletion result." });
  }
});

test("direct native deletion preserves invalid-request and transport errors without read-back", async () => {
  for (const failure of [invalidRequest("thread/delete"), new Error("Delete transport disconnected")]) {
    await assert.rejects(deleteCodexAppServerThread({
      threadId: "helper-thread",
      provider: {
        async deleteThread(threadId) { assert.equal(threadId, "helper-thread"); throw failure; },
        async interruptTurn() { assert.fail("Compensation must not interrupt"); },
        async readThread() { assert.fail("Compensation must retain the original native failure"); }
      }
    }), error => error === failure);
  }
});
