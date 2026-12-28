import assert from "node:assert/strict";
import test from "node:test";
import { createConversationChangeover } from "../src/server/conversation/continuity.js";

// The saved delivery record, kept as a copy so each write is what the next read sees.
function savedState(initial) {
  let value = initial === undefined ? undefined : structuredClone(initial);
  const writes = [];
  const released = [];
  const save = async next => { value = structuredClone(next); writes.push(structuredClone(next)); };
  return {
    writes, released,
    get value() { return value; },
    state: { async read() { return value === undefined ? undefined : structuredClone(value); }, write: save,
      async transaction(callback) { await callback({ write: save, async releaseBinding(replacement) { released.push(replacement.operationId); } }); } }
  };
}

function replacementUnavailable(messageCode, message) {
  return { status: 409, code: "conversation_replacement_unavailable", message, messageCode };
}

function replacingChangeover(saved, { closed = { ok: true }, inspected = [] } = {}) {
  return createConversationChangeover({ state: saved.state,
    identity: { async inspect(expectedId) { inspected.push(expectedId);
      return { bindingNames: ["codex_conversation_id"], previous: { conversationId: expectedId } }; } },
    agent: { async closeSession() { return closed; } } });
}

test("a replacement retry must match its saved operation, and a finished one returns as saved", async () => {
  const preparing = { operationId: "renew", engineId: "codex", status: "preparing", handover: "Continue.",
    bindingNames: ["codex_conversation_id"], previous: { conversationId: "thread-1" }, preparedAt: "2026-12-01T00:00:00.000Z" };
  const mismatch = replacementUnavailable("assistant.conversation.replacementRetryMismatch", "Replacement retry does not match the saved operation.");
  for (const retry of [{ expectedId: "thread-2" }, { engineId: "claude" }, { handover: "Something else." }]) {
    const saved = savedState({ lastEngine: "codex", engines: { codex: { seen: {} } }, replacement: preparing });
    await assert.rejects(replacingChangeover(saved).replace({ engineId: "codex", messages: [], operationId: "renew",
      expectedId: "thread-1", handover: "Continue.", ...retry }), mismatch, JSON.stringify(retry));
    assert.deepEqual(saved.writes, [], "The saved operation is kept as it was");
    assert.deepEqual(saved.released, []);
  }
  // Once ready, the operation has its briefing, so a retry returns it whatever briefing it brings.
  const ready = { ...preparing, status: "ready" };
  const saved = savedState({ lastEngine: "", engines: { codex: { seen: {} } }, replacement: ready });
  assert.deepEqual(await replacingChangeover(saved, { closed: { ok: false } }).replace({ engineId: "codex", messages: [],
    operationId: "renew", expectedId: "thread-1", handover: "Something else." }), { ok: true, replacement: ready });
  assert.deepEqual(saved.writes, []);
});

test("a replacement waits for earlier native work to finish before it prepares", async () => {
  for (const [record, messageCode, message] of [
    [{ replacement: { operationId: "earlier", engineId: "codex", status: "ready", previous: { conversationId: "thread-0" } } },
      "assistant.conversation.previousReplacementUnfinished", "Finish the previous native conversation replacement first."],
    [{ rewind: { completed: false } }, "assistant.conversation.previousReleaseUndoUnfinished",
      "An unfinished conversation Undo from a previous release blocks assistant work. Complete it using the previous release before upgrading."],
    [{ engines: { codex: { seen: {} }, claude: { seen: {}, pending: { messageId: "m-1", attempted: true } } } },
      "assistant.conversation.pendingDeliveryBeforeContextReplace", "Finish pending delivery before replacing native context."]
  ]) {
    const saved = savedState({ lastEngine: "codex", engines: { codex: { seen: {} } }, ...record });
    const inspected = [];
    await assert.rejects(replacingChangeover(saved, { inspected }).replace({ engineId: "codex", messages: [], operationId: "renew",
      expectedId: "thread-1", handover: "Continue." }), replacementUnavailable(messageCode, message));
    assert.deepEqual(inspected, [], "The predecessor is not inspected");
    assert.deepEqual(saved.writes, []);
  }
  // An accepted earlier replacement and a completed Undo leave nothing to wait for.
  const saved = savedState({ lastEngine: "codex", engines: { codex: { seen: {} } }, rewind: { completed: true },
    replacement: { operationId: "earlier", engineId: "codex", status: "accepted", previous: { conversationId: "thread-0" } } });
  assert.equal((await replacingChangeover(saved).replace({ engineId: "codex", messages: [], operationId: "renew",
    expectedId: "thread-1", handover: "Continue." })).replacement.status, "ready");
});

test("a replacement keeps its predecessor bound until native shutdown is confirmed", async () => {
  for (const [closed, expected] of [
    [{ ok: false }, replacementUnavailable("assistant.conversation.shutdownUnconfirmed", "Native conversation shutdown was not confirmed.")],
    [null, replacementUnavailable("assistant.conversation.shutdownUnconfirmed", "Native conversation shutdown was not confirmed.")],
    [{ ok: false, error: "The Codex process is still running." },
      { status: 409, code: "conversation_replacement_unavailable", message: "The Codex process is still running." }]
  ]) {
    const saved = savedState({ lastEngine: "codex", engines: { codex: { seen: { "turn-1/user/": "v1" } } } });
    const refusal = await replacingChangeover(saved, { closed }).replace({ engineId: "codex", messages: [], operationId: "renew",
      expectedId: "thread-1", handover: "Continue." }).then(() => assert.fail("The replacement is refused"), error => error);
    assert.deepEqual({ status: refusal.status, code: refusal.code, message: refusal.message,
      ...(refusal.messageCode ? { messageCode: refusal.messageCode } : {}) }, expected);
    assert.deepEqual(saved.released, [], "The predecessor's binding is not released");
    assert.equal(saved.value.replacement.status, "preparing", "The prepared operation is saved for its retry");
    assert.deepEqual(saved.value.engines.codex, { seen: { "turn-1/user/": "v1" } });
  }
});

test("a replacement's briefing is delivered only to a fresh successor, and the predecessor is retained otherwise", async () => {
  const ready = () => ({ lastEngine: "", engines: { codex: { seen: {} } },
    replacement: { operationId: "renew", engineId: "codex", status: "ready", handover: "Continue.",
      bindingNames: ["codex_conversation_id"], previous: { conversationId: "thread-1" } } });
  const input = { messageId: "m-1", message: "Carry on." };
  for (const [threadId, message] of [
    ["thread-1", "Native replacement must use a fresh successor before sending its briefing."],
    ["", "Native replacement must use a fresh successor before sending its briefing."],
    [undefined, "Native replacement delivery did not identify a fresh successor. The predecessor was retained."]
  ]) {
    const saved = savedState(ready());
    const changeover = createConversationChangeover({ state: saved.state,
      transcript: { async hasMessage() { return false; } },
      // A native session that announces the thread it sends to, or one that reports delivery without naming any.
      agent: { async sendMessage(sent) {
        if (threadId !== undefined) await sent.onPromptSending({ threadId });
        return { ok: true, delivered: true };
      } } });
    await assert.rejects(changeover.send({ engineId: "codex", messages: [], input }), { message }, String(threadId));
    assert.equal(saved.value.replacement.status, "ready", "The replacement is not accepted");
    assert.equal(saved.value.retiredConversations, undefined, "The predecessor is not retired");
    assert.equal(saved.value.engines.codex.pending.attempted, false, "No briefing was recorded as sent");
    assert.ok(saved.value.engines.codex.pending.message.includes(JSON.stringify({ handover: "Continue." })));
  }
  const saved = savedState(ready());
  const changeover = createConversationChangeover({ state: saved.state,
    transcript: { async hasMessage() { return false; } },
    agent: { async sendMessage(sent) { await sent.onPromptSending({ threadId: "thread-2" }); return { ok: true, delivered: true }; } } });
  assert.equal((await changeover.send({ engineId: "codex", messages: [], input })).delivered, true);
  assert.equal(saved.value.replacement.status, "accepted");
  assert.equal(saved.value.replacement.successorConversationId, "thread-2");
  assert.deepEqual(saved.value.retiredConversations.map(({ conversationId, successorConversationId }) => ({ conversationId, successorConversationId })),
    [{ conversationId: "thread-1", successorConversationId: "thread-2" }]);
});
