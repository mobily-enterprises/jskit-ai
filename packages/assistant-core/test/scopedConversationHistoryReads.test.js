import assert from "node:assert/strict";
import test from "node:test";
import { storedConversationHistory } from "../src/server/conversation/continuity.js";
import { createConversationTranscript } from "../src/server/conversation/transcript.js";
import {
  inspectPersistentConversationDelivery,
  preparePersistentConversationChangeover
} from "../src/server/conversation/providers/scoped.js";
import { longConversationRecord, measuredConversationStorage } from "./fixtures/longConversation.js";

// A scoped (temporary) conversation's AI change and its delivery checks read what they need of a long history, never
// all of it: the turns of a message checked, found through the transcript's message index, and what an engine missed,
// through the host's history reader after its saved revision. Each reads the same turns at 50 as at 5,000.

const SMALL = 50;
const LARGE = 5_000;
const ENGINE = "codex";

/**
 * A host's scoped conversation over JSKIT's storage, `size` turns long, which the codex engine has seen through its
 * revision. Its log (`shown`) is counted apart: the snapshot read before an AI change (readPersistentConversation)
 * projects the whole saved transcript for its caller, which is not one of the reads measured here.
 * @param {number} size
 */
async function scopedConversation(size) {
  const record = longConversationRecord(size);
  const measured = measuredConversationStorage({ chat: record });
  const shown = measuredConversationStorage({ chat: record });
  const transcript = createConversationTranscript({ storage: measured.storage });
  const shownTranscript = createConversationTranscript({ storage: shown.storage });
  const read = (operation) => measured.storage.read("chat", operation);
  const history = storedConversationHistory(read);
  const { sequence } = await history.readChangesAfter(Number.MAX_SAFE_INTEGER);
  let saved = { lastEngine: ENGINE, engines: { [ENGINE]: { seen: {}, seenThrough: sequence } } };
  const state = { read: async () => saved, write: async (value) => { saved = value; } };
  const chat = { conversationId: "chat", providerConversationId: "", status: "completed", messageId: "", runId: "" };
  const prompts = [];
  const operations = {
    async readConversation() { return { status: "ready" }; },
    async inspectMessageAdmission() { return { admission: "accepted" }; }
  };
  const host = {
    sessionId: "session",
    context: { session: {} },
    changeoverContext: { session: {} },
    record: chat,
    operations,
    store: {
      readConversationLog: () => shownTranscript.readConversationLog("chat"),
      readConversationStream: () => ({ messages: [] }),
      // The scoped store's transcript transactions are its conversation's, whatever id they are given.
      conversationStorage: { read: (_id, operation) => read(operation), write: (_id, operation) => measured.storage.write("chat", operation) }
    },
    records: {
      input: (value, input = {}) => ({ ...value, ...input }),
      read: async () => chat,
      save: async (_context, value, patch) => ({ ...value, ...patch }),
      bind: async (_context, value, patch) => ({ ...value, ...patch })
    },
    receipts: { persisted: () => true, afterAdmission: () => false, pending: () => saved.engines[ENGINE]?.pending },
    projection: {
      context: (context) => context,
      messageScope: (_context, scope) => scope,
      message: (message) => message,
      messageMetadata: () => ({}),
      snapshot: (value) => value
    },
    publish: async () => {},
    prepare: {
      // The host gives its reader of what an engine missed and no list of the whole history.
      async continuity() {
        return { state, transcript: { hasMessage: (messageId) => transcript.conversationMessageIdExists("chat", messageId),
          writeUserMessage: async () => prompts.push("written") }, engineId: ENGINE, history };
      }
    }
  };
  return { measured, shown, host, prompts, state: () => saved, sequence };
}

test("a scoped conversation's delivery check finds its message through the transcript's index, the same reads at 50 turns as at 5,000", async () => {
  const reads = {};
  for (const size of [SMALL, LARGE]) {
    const { measured, shown, host } = await scopedConversation(size);
    const messageId = `${String(size - 10).padStart(6, "0")}-user`;
    measured.reset();
    shown.reset();
    const receipt = await inspectPersistentConversationDelivery({ ...host, input: { messageId } });
    reads[size] = measured.counted.reads + shown.counted.reads;
    assert.equal(receipt.status, "accepted");
    assert.equal(receipt.turnId, String(size - 10).padStart(6, "0"));
    assert.equal(receipt.duplicate, true);
  }
  assert.ok(reads[LARGE] <= 4, `The delivery check read ${reads[LARGE]} turns of ${LARGE}.`);
  assert.equal(reads[LARGE], reads[SMALL], `It read ${reads[SMALL]} turns at ${SMALL} and ${reads[LARGE]} at ${LARGE}.`);
});

test("a scoped conversation's AI change and a changeover's delivery check read what the engine missed through the host's reader, the same at 50 turns as at 5,000", async () => {
  const reads = {};
  for (const size of [SMALL, LARGE]) {
    const conversation = await scopedConversation(size);
    const { measured, shown, host } = conversation;
    measured.reset();
    await preparePersistentConversationChangeover(host);
    const change = measured.counted.reads;
    // The AI change remembered the engine's binding at the history's revision, having read nothing it had seen.
    assert.equal(conversation.state().lastEngine, ENGINE);
    assert.ok(Number.isSafeInteger(conversation.state().engines[ENGINE].seenThrough));
    // A message the changeover attempted and whose receipt it did not record: its check asks the engine, through the
    // same reader, and finds the message's turn through the index.
    const messageId = `${String(size - 1).padStart(6, "0")}-user`;
    conversation.state().engines[ENGINE].pending = { messageId, attempted: true, threadId: "native", seen: {},
      seenThrough: conversation.sequence };
    measured.reset();
    shown.reset();
    const receipt = await inspectPersistentConversationDelivery({ ...host, input: { messageId } });
    reads[size] = { change, check: measured.counted.reads + shown.counted.reads };
    assert.deepEqual(conversation.prompts, ["written"], "The engine's receipt records the message once.");
    assert.equal(receipt.status, "accepted");
    assert.equal(receipt.turnId, String(size - 1).padStart(6, "0"));
  }
  for (const name of ["change", "check"]) {
    assert.ok(reads[LARGE][name] <= 4, `The ${name} read ${reads[LARGE][name]} turns of ${LARGE}.`);
    assert.equal(reads[LARGE][name], reads[SMALL][name],
      `The ${name} read ${reads[SMALL][name]} turns at ${SMALL} and ${reads[LARGE][name]} at ${LARGE}.`);
  }
});

test("a scoped conversation's delivery check reads its own conversation, not the session's main one with the same message id", async () => {
  const at = new Date(Date.UTC(2026, 0, 1)).toISOString();
  const messages = (text, messageId = "question") => [{ role: "user", text, messageId, at },
    { role: "assistant", text: "Done.", messageId: `${text}-reply`, at }];
  // The session's main conversation holds a message with the same id in another turn.
  const main = { turns: new Map([["000001", { messages: messages("first", "first") }], ["000002", { messages: messages("main") }]]), metadata: {} };
  const chat = { turns: new Map([["000001", { messages: messages("chat") }]]), metadata: {} };
  const measured = measuredConversationStorage({ main, chat });
  // A store keyed by scope: the bare session id reads the main conversation, a conversation's scope reads that one.
  const named = scope => typeof scope === "string" ? "main" : scope.conversationId;
  const transcript = createConversationTranscript({ storage: measured.storage });
  const store = {
    readConversationLog: scope => transcript.readConversationLog(named(scope)),
    conversationStorage: { read: (scope, operation) => measured.storage.read(named(scope), operation) }
  };
  const receipt = await inspectPersistentConversationDelivery({
    sessionId: "session", input: { messageId: "question" }, context: { session: {} }, store, prepare: {},
    record: { conversationId: "chat" },
    operations: { async inspectMessageAdmission() { return { admission: "unknown" }; } },
    receipts: { pending: () => null }
  });
  assert.deepEqual(receipt, { status: "accepted", messageId: "question", turnId: "000001", duplicate: true });
});

test("a scoped conversation whose native turn is still running refuses an AI change before stopping or remembering anything", async () => {
  for (const status of ["starting", "inProgress"]) {
    const conversation = await scopedConversation(SMALL);
    const { host } = conversation;
    const before = structuredClone(conversation.state());
    const trace = [];
    const record = { ...host.record, providerConversationId: "native-1", runId: "run-1" };
    const running = { ...host, record,
      records: { ...host.records, read: async () => record },
      operations: { ...host.operations,
        async readConversation() { trace.push("read"); return { status, messages: [] }; },
        async stopConversation() { trace.push("stop"); return { ok: true }; } } };
    await assert.rejects(preparePersistentConversationChangeover(running), (error) => {
      assert.equal(error.message, "Stop this temporary conversation before changing its AI.");
      assert.equal(error.messageCode, "assistant.conversation.stopTemporaryBeforeChange");
      assert.deepEqual(error.messageParams, {});
      return true;
    }, status);
    assert.equal(trace.includes("stop"), false, `${status}: nothing is stopped`);
    assert.deepEqual(conversation.state(), before, `${status}: the engine's binding is not remembered`);
  }
});
