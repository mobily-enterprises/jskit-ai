import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryConversationStorage } from "../src/server/conversation/memoryStorage.js";
import { createReentrantConversationStorage } from "../src/server/conversation/storage.js";
import { createConversationTranscript } from "../src/server/conversation/transcript.js";
import { createConversationReads } from "../src/server/conversation/conversationReads.js";
import { createConversationDelivery } from "../src/server/conversation/conversationDelivery.js";
import { conversationRuntimeRequest } from "../src/server/conversation/runtimeStateUpgrade.js";

// Native delivery receipts of one runtime-stored Codex conversation, over the runtime's own storage, transcript and
// reads. The engine's admission inspection is the double: it answers as a native owner does, and where another
// server changes the saved conversation while it inspects, it writes that change to the same storage first.

const at = "2026-01-01T00:00:00.000Z";
const context = { actor: { id: "owner" } };

function deliveryFixture({ canonicalTranscript = false, runtime = {}, inspectAdmission } = {}) {
  const storage = createReentrantConversationStorage(createMemoryConversationStorage());
  const transcript = createConversationTranscript({ storage, applicationTurns: true });
  const reads = createConversationReads({ storage, transcript, streams: {}, turnLeases: {}, attachmentsOffered: false, completedEnvelope: false });
  const emitted = [];
  const events = { async access() {}, async emit(_entry, event) { emitted.push(event); } };
  const entries = { readState: async entry => (await storage.read(entry.id, transaction => transaction.readMetadata())).runtime };
  const delivery = createConversationDelivery({ storage, transcript, events, entries, reads, limits: {}, persistCommentary: true,
    completedEnvelope: false, maximumFinalReply: 10_000, maximumCompletedOutput: 10_000 });
  const entry = { id: "chat", engine: "codex", segmentId: "segment-1", active: null,
    driver: { canonicalTranscript }, provider: { inspectAdmission: input => inspectAdmission(input, fixture) } };
  const fixture = { storage, delivery, entry, emitted,
    metadata: () => storage.read(entry.id, transaction => transaction.readMetadata()),
    turn: turnId => storage.read(entry.id, transaction => transaction.readTurn(turnId)),
    changeRuntime: change => storage.write(entry.id, async transaction => {
      const metadata = await transaction.readMetadata();
      change(metadata.runtime);
      await transaction.writeMetadata(metadata);
    }),
    authored: (messageId, turnRuntime) => storage.write(entry.id, async transaction => {
      const turnId = await transaction.nextTurnId();
      await transaction.appendMessage(turnId, { role: "user", origin: "user", messageId, text: "Hello.", at,
        turnMetadata: { runtime: { engine: "codex", origin: "user", ...turnRuntime } } });
      return turnId;
    }) };
  return storage.write(entry.id, async transaction => {
    await transaction.writeMetadata({ runtime: { version: 4, engine: "codex", segmentId: "segment-1", predecessors: [],
      changeover: { lastEngine: "codex", engines: { codex: { seen: {} } } }, binding: { threadId: "thread-1" }, configuration: { model: "gpt-test" },
      ...runtime } });
  }).then(() => fixture);
}

const pendingRequest = { messageId: "message-1", text: "Hello.", origin: "user", attachments: [], at, attempted: true };
// The attempted request as version 4 stores it: the authored request, and its attempt as the engine's pending changeover entry.
const { attempted: _attempted, ...authoredRequest } = pendingRequest;
const attemptedRuntime = { request: authoredRequest,
  changeover: { lastEngine: "codex", engines: { codex: { seen: {}, pending: { messageId: "message-1", attempted: true } } } } };
const replacementPending = { statusCode: 409, code: "conversation_replacement_pending_before_recovery",
  message: "Finish the native replacement before recovering output.",
  messageCode: "assistant.conversation.replacementPendingBeforeRecovery" };

test("a native delivery receipt is saved only on its own segment, with a history cursor and its own authored request", async () => {
  const f = await deliveryFixture({ runtime: attemptedRuntime });
  const state = f.delivery.changeoverState(f.entry, null);
  const before = await f.metadata();

  await assert.rejects(state.write({ lastEngine: "codex", engines: { codex: {} } }),
    { message: "Native delivery has no saved history cursor." });
  await assert.rejects(state.write({ lastEngine: "codex", engines: { codex: { seen: {}, pending: { messageId: "another-message" } } } }),
    { message: "A native prompt has no matching authored request." });
  assert.deepEqual(await f.metadata(), before);

  await state.write({ lastEngine: "codex", engines: { codex: { seen: { "000001/user/": "v1" }, pending: { messageId: "message-1", threadId: "thread-1" } } } });
  const saved = (await f.metadata()).runtime;
  // The authored request stays on the runtime, and the receipt with its history cursor is the engine's changeover entry: read
  // together, the request is the saved one with the receipt's thread.
  assert.deepEqual(saved.changeover.engines.codex.seen, { "000001/user/": "v1" });
  assert.deepEqual(conversationRuntimeRequest(saved), { ...pendingRequest, threadId: "thread-1" });
  assert.deepEqual(saved.request, authoredRequest);

  await f.changeRuntime(runtime => { runtime.segmentId = "segment-2"; });
  const moved = await f.metadata();
  await assert.rejects(state.write({ lastEngine: "codex", engines: { codex: { seen: {} } } }),
    { message: "The native conversation changed before its delivery was saved." });
  assert.deepEqual(await f.metadata(), moved);
});

test("recovering a native goal continuation whose goal command is missing is refused", async () => {
  const f = await deliveryFixture({ inspectAdmission: () => assert.fail("No admission is inspected without the goal command.") });
  await f.authored("continuation", { segmentId: "segment-1", status: "running", goalMessageId: "goal-message" });
  await assert.rejects(f.delivery.recoverDelivery(f.entry, context, "continuation"),
    { message: "The goal command for this native continuation is missing." });
});

test("recovering a delivery while a native replacement is pending is refused before and after its inspection", async () => {
  const waiting = await deliveryFixture({ runtime: { ...attemptedRuntime, replacement: { engine: "claude", request: { operation: "replace" } } },
    inspectAdmission: () => assert.fail("No admission is inspected while a replacement is pending.") });
  await assert.rejects(waiting.delivery.recoverDelivery(waiting.entry, context, "message-1"), replacementPending);

  for (const canonicalTranscript of [true, false]) {
    let turnId;
    const f = await deliveryFixture({ canonicalTranscript, runtime: attemptedRuntime,
      async inspectAdmission(_input, fixture) {
        // A canonical engine writes its authored receipt as it confirms it; another server then starts a replacement.
        if (canonicalTranscript) turnId = await fixture.authored("message-1", { segmentId: "segment-1", status: "running" });
        await fixture.changeRuntime(runtime => { runtime.replacement = { engine: "claude", request: { operation: "replace" } }; });
        return { accepted: true, status: "completed", messages: [{ id: "reply", role: "assistant", text: "Hi." }] };
      } });
    await assert.rejects(f.delivery.recoverDelivery(f.entry, context, "message-1"), replacementPending);
    if (canonicalTranscript) assert.equal((await f.turn(turnId)).metadata.runtime.status, "running");
    else assert.equal(await f.turn("000001"), null, "No authored turn is recovered into a replaced conversation");
    assert.deepEqual(f.emitted, []);
  }
});

test("a canonical native receipt is recovered only when it saved its authored message on this segment", async () => {
  const missing = await deliveryFixture({ canonicalTranscript: true, runtime: attemptedRuntime,
    inspectAdmission: () => ({ accepted: true, status: "completed" }) });
  await assert.rejects(missing.delivery.recoverDelivery(missing.entry, context, "message-1"),
    { message: "The native receipt did not persist its authored message." });

  let turnId;
  const elsewhere = await deliveryFixture({ canonicalTranscript: true, runtime: attemptedRuntime,
    async inspectAdmission(_input, fixture) {
      turnId = await fixture.authored("message-1", { segmentId: "segment-0", status: "running" });
      return { accepted: true, status: "completed" };
    } });
  await assert.rejects(elsewhere.delivery.recoverDelivery(elsewhere.entry, context, "message-1"),
    { message: "The native receipt belongs to another conversation segment." });
  assert.equal((await elsewhere.turn(turnId)).metadata.runtime.status, "running");
  assert.deepEqual(elsewhere.emitted, []);
});

test("recovering a delivered turn whose native history names another native turn is refused and changes nothing", async () => {
  const f = await deliveryFixture({
    inspectAdmission: input => {
      assert.equal(input.nativeTurnId, "native-turn-1");
      return { accepted: true, nativeTurnId: "native-turn-2", status: "complete", messages: [{ id: "reply", role: "assistant", text: "Hi." }] };
    } });
  const turnId = await f.authored("message-1", { segmentId: "segment-1", status: "running", nativeTurnId: "native-turn-1" });
  const before = await f.turn(turnId);
  await assert.rejects(f.delivery.recoverDelivery(f.entry, context, "message-1"),
    { message: "Native history changed the accepted turn's identity." });
  assert.deepEqual(await f.turn(turnId), before);
  assert.deepEqual(f.emitted, []);
});
