import assert from "node:assert/strict";
import { test } from "node:test";
import { createCodexThreadReadiness } from "../src/server/conversation/codexThreadReadiness.js";

/**
 * Readiness over one managed provider, `managed` its saved record (or none), whose thread reads as `status`. The
 * provider records what it is asked; the subscription is current unless `subscribed` is false.
 */
function readiness({ managed, status = "idle", subscribed = true } = {}) {
  const asked = [];
  const provider = {
    async readThreadStatus(threadId) { asked.push(["read", threadId]); return { raw: { id: threadId, status: { type: status } } }; },
    async ensureThreadControls(threadId) { asked.push(["controls", threadId]); return { ok: true }; },
    ensureAvailable: () => assert.fail("a check without reconnect starts no runtime"),
    resumeThread: () => assert.fail("a check without reconnect resumes no thread")
  };
  const providerSessions = {
    assertOpen() {},
    managed: new Map(managed ? [["provider-1", managed]] : []),
    owner: { providers: new Map([["provider-1", provider]]), acquireRuntime: () => assert.fail("no runtime is acquired") },
    connectionPolicy: () => ({ assertCurrent() {}, readSession: async () => ({ sessionId: "session-1", agentRuns: [] }) })
  };
  const owner = createCodexThreadReadiness({
    providerSessions,
    selection: { codexAppServerSessionObserverOptions: () => ({}) },
    observer: {
      eventSubscriptionKey: (providerKey, threadId) => `${providerKey}:${threadId}`,
      eventSubscriptionIsCurrent: () => subscribed,
      subscribeEvents: () => assert.fail("a check without reconnect subscribes to nothing")
    },
    turnState: () => ({ active: false }),
    debugLog() {},
    debugError: String
  });
  return { owner, asked };
}

test("a managed connection check refuses a provider without its managed record", async () => {
  const { owner, asked } = readiness();
  await assert.rejects(owner.checkManagedConnection("provider-1"), { message: "Codex app-server managed connection is incomplete." });
  await assert.rejects(readiness({ managed: { threadId: "thread-1" } }).owner.checkManagedConnection("provider-1"),
    { message: "Codex app-server managed connection is incomplete." }, "a record without its session is incomplete too");
  assert.deepEqual(asked, []);
});

test("a check without reconnect reports that an unloaded thread or a stale subscription needs preparation", async () => {
  const managed = { sessionId: "session-1", threadId: "thread-1", workdir: "/work" };
  const unloaded = readiness({ managed, status: "notLoaded" });
  assert.deepEqual(await unloaded.owner.checkManagedConnection("provider-1", { reconnect: false }), { ok: true, requiresPreparation: true });
  assert.deepEqual(unloaded.asked, [["read", "thread-1"], ["controls", "thread-1"]]);
  const stale = readiness({ managed, status: "idle", subscribed: false });
  assert.deepEqual(await stale.owner.checkManagedConnection("provider-1", { reconnect: false }), { ok: true, requiresPreparation: true });
  assert.deepEqual(await readiness({ managed: { sessionId: "session-1", threadId: "" } }).owner
    .checkManagedConnection("provider-1", { reconnect: false }), { ok: true, status: "available" }, "a record without a thread is available");
});
