import assert from "node:assert/strict";
import { appendFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { applicationMessageTurn, assistantConversationTurn, createCodexConversationStore, submittedConversationTurn }
  from "../src/server/conversation/codexConversationStore.js";
import { createConversationTranscript } from "../src/server/conversation/transcript.js";
import { createConversationStreams } from "../src/server/conversation/streams.js";
import { createReentrantConversationStorage } from "../src/server/conversation/storage.js";
import { holdDeadlines } from "./fixtures/heldDeadlines.js";
import { fixture, lostAcknowledgement, nativeReceived } from "./fixtures/codexConversationSession.js";
import { longConversationRecord, measuredConversationStorage } from "./fixtures/longConversation.js";

// The Codex owner finds one saved message through the transcript's message index, never by reading every turn: the
// same turns are read at 50 as at 5,000.

const SMALL = 50;
const LARGE = 5_000;
const turnId = index => String(index).padStart(6, "0");

test("the Codex store finds a submitted message's turn reading the same turns at 50 turns as at 5,000", async () => {
  const reads = {};
  for (const size of [SMALL, LARGE]) {
    const record = longConversationRecord(size);
    record.metadata = { runtime: { engine: "codex", segmentId: "segment" } };
    const measured = measuredConversationStorage({ conversation: record });
    const transcript = createConversationTranscript({ storage: measured.storage, applicationTurns: true });
    const store = createCodexConversationStore({ storage: measured.storage, scope: "conversation", segmentId: "segment",
      isCurrent: () => true, transcript, streams: createConversationStreams() });
    measured.reset();
    const found = await submittedConversationTurn(store, "conversation", `${turnId(size - 10)}-user`);
    assert.equal(found.turnId, turnId(size - 10));
    assert.equal(await submittedConversationTurn(store, "conversation", "never-sent"), undefined);
    reads[size] = measured.counted.reads;
  }
  assert.ok(reads[LARGE] <= 2, `Finding one message read ${reads[LARGE]} turns of ${LARGE}.`);
  assert.equal(reads[LARGE], reads[SMALL], `It read ${reads[SMALL]} turns at ${SMALL} and ${reads[LARGE]} at ${LARGE}.`);
});

test("the Codex output writer finds its outer application turn reading the same turns at 50 turns as at 5,000", async () => {
  const reads = {};
  for (const size of [SMALL, LARGE]) {
    const record = longConversationRecord(size);
    const at = new Date(Date.UTC(2026, 0, 1)).toISOString();
    record.turns.set(turnId(size + 1), { messages: [{ role: "system", origin: "application", messageId: "outer", text: "Check the build.", at }] });
    const measured = measuredConversationStorage({ conversation: record });
    measured.reset();
    const [found, stale] = await measured.storage.read("conversation", async transaction => [
      await applicationMessageTurn(transaction, "outer"),
      // A stale outer turn id reads nothing, not the whole history.
      await applicationMessageTurn(transaction, "stale-outer")
    ]);
    assert.equal(found.turnId, turnId(size + 1));
    assert.equal(stale, null);
    reads[size] = measured.counted.reads;
  }
  assert.ok(reads[LARGE] <= 1, `Finding the outer turn read ${reads[LARGE]} turns of ${LARGE}.`);
  assert.equal(reads[LARGE], reads[SMALL], `It read ${reads[SMALL]} turns at ${SMALL} and ${reads[LARGE]} at ${LARGE}.`);
});

// The fake Codex appends each trace row while the test polls the trace (nativeReceived): a row whose line has not ended
// is still being written, so the poll neither parses nor counts it.
test("a native trace row the fake Codex is still writing is read only once its line ends", async t => {
  const f = await fixture(t);
  const trace = path.join(f.directory, "trace.jsonl");
  const row = JSON.stringify({ method: "turn/start", params: { clientUserMessageId: "lost" } });
  await appendFile(trace, row.slice(0, 20));
  assert.equal(await nativeReceived(f, "turn/start", "lost"), false);
  await appendFile(trace, `${row.slice(20)}\n`);
  assert.equal(await nativeReceived(f, "turn/start", "lost"), true);
});

test("inspecting a lost Codex acknowledgement reads the same turns at 50 saved turns as at 5,000", async t => {
  const reads = {};
  for (const size of [SMALL, LARGE]) {
    await t.test(`at ${size} saved turns`, async t => {
      const measured = measuredConversationStorage({ conversation: longConversationRecord(size) });
      const deadlines = holdDeadlines(t, lostAcknowledgement.admissionTimeoutMs);
      const f = await fixture(t, { storage: () => measured.storage, limits: lostAcknowledgement });
      // The first message joins the saved chat, carrying its history; the lost one returns to it.
      await f.conversation.send({ messageId: "joining", text: "Hello" });
      await f.conversation.wait();
      const lost = { messageId: "lost", text: "lost" };
      await deadlines.expire(assert.rejects(f.conversation.send(lost), /timed out/), () => nativeReceived(f, "turn/start", lost.messageId));
      assert.equal((await f.conversation.read()).status, "unconfirmed");
      measured.reset();
      const receipt = await f.conversation.inspectDelivery({ messageId: lost.messageId });
      reads[size] = measured.counted.reads;
      assert.equal(receipt.status, "accepted");
    });
  }
  assert.equal(reads[LARGE], reads[SMALL], `Inspecting read ${reads[SMALL]} turns at ${SMALL} and ${reads[LARGE]} at ${LARGE}.`);
});

test("the Codex store finds a saved reply's turn reading the same turns at 50 turns as at 5,000", async () => {
  const reads = {};
  for (const size of [SMALL, LARGE]) {
    const record = longConversationRecord(size);
    record.metadata = { runtime: { engine: "codex", segmentId: "segment" } };
    const measured = measuredConversationStorage({ conversation: record });
    const transcript = createConversationTranscript({ storage: measured.storage, applicationTurns: true });
    const store = createCodexConversationStore({ storage: measured.storage, scope: "conversation", segmentId: "segment",
      isCurrent: () => true, transcript, streams: createConversationStreams() });
    measured.reset();
    const found = await assistantConversationTurn(store, "conversation", `${turnId(size - 10)}-assistant`);
    assert.equal(found.turnId, turnId(size - 10));
    assert.equal(await assistantConversationTurn(store, "conversation", "never-answered"), undefined);
    reads[size] = measured.counted.reads;
  }
  assert.ok(reads[LARGE] <= 1, `Finding one reply read ${reads[LARGE]} turns of ${LARGE}.`);
  assert.equal(reads[LARGE], reads[SMALL], `It read ${reads[SMALL]} turns at ${SMALL} and ${reads[LARGE]} at ${LARGE}.`);
});

test("a native reply written while its request is pending reads the same turns at 50 turns as at 5,000", async () => {
  const reads = {};
  for (const size of [SMALL, LARGE]) {
    const record = longConversationRecord(size);
    // The request's outer message is not a turn yet: the run names it, and the pending request authors it.
    record.metadata = { runtime: { engine: "codex", segmentId: "segment",
      binding: { threadId: "thread", codexAppServerRun: { providerThreadId: "thread", providerTurnId: "native-turn", outerTurnId: "pending-outer" } },
      request: { messageId: "pending-outer", origin: "user" } } };
    const measured = measuredConversationStorage({ conversation: record });
    // As the conversation owner opens it: the store's run write holds the transcript's own write.
    const storage = createReentrantConversationStorage(measured.storage);
    const transcript = createConversationTranscript({ storage, applicationTurns: true });
    const store = createCodexConversationStore({ storage, scope: "conversation", segmentId: "segment",
      isCurrent: () => true, transcript, streams: createConversationStreams() });
    measured.reset();
    const written = await store.writeConversationThinkingMessage("conversation", {
      messageId: "native-thinking", text: "Reading the build report.", nativeIdentity: { threadId: "thread", turnId: "native-turn" }
    });
    reads[size] = measured.counted.reads;
    assert.equal(written.metadata.runtime.origin, "user", "the pending request still authors the native output");
  }
  assert.equal(reads[LARGE], reads[SMALL], `One native write read ${reads[SMALL]} turns at ${SMALL} and ${reads[LARGE]} at ${LARGE}.`);
});
