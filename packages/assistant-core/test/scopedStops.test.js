import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { conversationStop } from "../src/server/conversation/index.js";
import { createCodexConversationDriver } from "../src/server/conversation/providers/codexDriver.js";
import { createOpenCodeConversationDriver } from "../src/server/conversation/providers/opencodeDriver.js";

// A scoped Codex or OpenCode conversation's Stop records the stop the runtime gives it: the time limit's, not one made
// again from the handle's person, which made a time limit read as that person's Stop.
const person = { actor: { id: "kim", displayName: "Kim Ito" } };
const timeLimit = conversationStop(person, { timeLimit: true });

test("a scoped Codex conversation's Stop records the stop it is given", async () => {
  const recorded = [];
  const driver = createCodexConversationDriver({ host: { workdir: tmpdir() } });
  const handle = await driver.open({ conversation: { sessionId: "session", namespace: "scoped", engine: "codex",
    native: { scoped: { conversationId: "native-1", context: person },
      runOwner: { async stopConversation(_sessionId, _input, _context, options) { recorded.push(options?.stop); return { ok: true }; } },
      preparation: { cleanup: () => ({}) } } } });
  await handle.cancel({ input: {}, context: person, stop: timeLimit });
  assert.deepEqual(recorded.map(stop => [stop?.message, stop?.stopped?.by]), [[timeLimit.message, "timeLimit"]]);
});

test("a scoped OpenCode conversation's Stop records the stop it is given", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "jskit-scoped-stop-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const recorded = [];
  const driver = createOpenCodeConversationDriver({ host: { workdir: directory, conversation: () => null } });
  const handle = await driver.open({ conversation: { sessionId: "session", namespace: "scoped", engine: "opencode",
    native: { scoped: { conversationId: "native-1", context: person },
      owner: { async stopPreparedConversation(_prepared, _input, stop) { recorded.push(stop); return { ok: true }; } },
      preparation: { existing: async () => ({}), cleanup: () => ({}) } } } });
  await handle.cancel({ input: {}, context: person, stop: timeLimit });
  assert.deepEqual(recorded.map(stop => [stop?.message, stop?.stopped?.by]), [[timeLimit.message, "timeLimit"]]);
});
