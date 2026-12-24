import assert from "node:assert/strict";
import test from "node:test";
import { createClaudeSessionCleanup } from "../src/server/conversation/claudeSessionCleanup.js";

// A session with many idle saved conversations and one whose execution an
// earlier server left unproven, listed with their records in one store query.
test("recovering saved custody reads a session's records from its listing, not one store read per conversation", async () => {
  const context = { key: "root\0session-1", sessionId: "session-1" };
  const records = Object.fromEntries(Array.from({ length: 300 }, (_, index) => [
    `idle-${index}`, JSON.stringify({ executionId: "", state: "ready" })
  ]));
  records["held-1"] = JSON.stringify({ executionId: "execution-1", state: "ready" });
  let reads = 0;
  const acquired = [];
  const cleanup = createClaudeSessionCleanup({
    entries: new Map(),
    store: {
      readSessionConversations: () => ({ context, ids: Object.keys(records), records }),
      read: (_context, conversationId) => { reads += 1; return records[conversationId]; }
    },
    configRoot: "/claude",
    acquire: async (_context, conversationId) => { acquired.push(conversationId); },
    savedState: (saved) => JSON.parse(saved || "{}"),
    holdsNativeWork: () => false,
    disconnectedMessage: "The server restarted."
  });

  const result = await cleanup.reconcileSessions([{ sessionId: "session-1" }], {}, { readContext: async () => context });

  assert.equal(result.ok, true);
  assert.deepEqual(acquired, ["held-1"], "only the conversation holding custody is reopened");
  assert.equal(reads, 0, `the listing's records are used: ${reads} store reads for 301 saved conversations`);
});

test("recovering saved custody still reads each record when the store lists only ids", async () => {
  const context = { key: "root\0session-1", sessionId: "session-1" };
  const records = { "idle-1": JSON.stringify({ state: "ready" }), "held-1": JSON.stringify({ state: "active" }) };
  const acquired = [];
  const cleanup = createClaudeSessionCleanup({
    entries: new Map(),
    store: {
      readSessionConversations: async () => ({ context, ids: Object.keys(records) }),
      read: async (_context, conversationId) => records[conversationId]
    },
    configRoot: "/claude",
    acquire: async (_context, conversationId) => { acquired.push(conversationId); },
    savedState: (saved) => JSON.parse(saved || "{}"),
    holdsNativeWork: () => false,
    disconnectedMessage: "The server restarted."
  });

  await cleanup.reconcileSessions([{ sessionId: "session-1" }], {}, { readContext: async () => context });

  assert.deepEqual(acquired, ["held-1"]);
});
