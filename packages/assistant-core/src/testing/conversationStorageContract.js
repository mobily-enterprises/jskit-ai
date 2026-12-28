import assert from "node:assert/strict";
import { conversationTurnFacts, createConversationTranscript } from "../server/conversation/transcript.js";

/** Each turn's facts from listTurnFacts() and from readTurn, when the transaction offers listTurnFacts(). */
async function turnFactsAndReads(transaction) {
  // readable-check: allow method-probe - optional operation: only a transaction that lists turn facts has them checked
  if (typeof transaction.listTurnFacts !== "function") return null;
  const turns = await Promise.all((await transaction.listTurnIds()).map(id => transaction.readTurn(id)));
  return { listed: await transaction.listTurnFacts(), read: turns.map(conversationTurnFacts) };
}

/**
 * A runtime write or read that names a turn the conversation does not have, or a summary without text, is refused, and
 * the refused write changes nothing.
 */
async function verifyRuntimeRefusals(storage, scope, { turnId, summary }) {
  const snapshot = () => storage.read(scope, async transaction => ({ ids: await transaction.listTurnIds(),
    turn: await transaction.readTurn(turnId), summary: await transaction.readSummary() }));
  const before = await snapshot();
  await assert.rejects(storage.write(scope, transaction => transaction.updateTurnMetadata("999999", { product: { lost: true } })),
    /does not exist/, "updateTurnMetadata refuses a turn that does not exist.");
  await assert.rejects(storage.read(scope, transaction => transaction.readTurnsAfter("999999")),
    /does not exist/, "readTurnsAfter refuses a turn that does not exist.");
  await assert.rejects(storage.write(scope, transaction => transaction.writeSummary({ text: "A summary of no turn", throughTurnId: "999999" })),
    /does not exist/, "writeSummary refuses a turn that does not exist.");
  for (const text of ["", "   ", undefined]) {
    await assert.rejects(storage.write(scope, transaction => transaction.writeSummary({ text, throughTurnId: turnId })),
      /summary requires text/, "writeSummary refuses a summary without text.");
  }
  const after = await snapshot();
  assert.deepEqual(after, before, "A refused runtime write changes nothing.");
  assert.deepEqual(after.summary, summary);
}

/**
 * When the storage keeps revisions (readRevision and readChangesAfter): each write that changes a turn takes
 * the next one, its stamps are saved with the turn and read back, and nothing else moves the revision.
 */
async function verifyRevisions(storage, scope) {
  // readable-check: allow method-probe - optional operation: only a storage that keeps revisions has them checked
  const keeps = await storage.read(scope, transaction => typeof transaction.readRevision === "function" && typeof transaction.readChangesAfter === "function");
  if (!keeps) return;
  const read = turnId => storage.read(scope, async transaction => ({ revision: await transaction.readRevision(),
    turn: await transaction.readTurn(turnId) }));
  const changes = (after) => storage.read(scope, transaction => transaction.readChangesAfter(after));
  for (const after of [-2, 1.5, "3", null]) {
    await assert.rejects(changes(after), /revision is a whole number from -1/, `readChangesAfter refuses ${JSON.stringify(after)}.`);
  }
  const start = await storage.read(scope, transaction => transaction.readRevision());
  const question = { role: "user", messageId: "revision-question", text: "A question", at: "2026-01-01T00:00:10.000Z" };
  const turnId = await storage.write(scope, async transaction => {
    const id = await transaction.nextTurnId();
    await transaction.appendMessage(id, question);
    return id;
  });
  const asked = await read(turnId);
  assert.ok(asked.revision > start, "A write that adds a message takes a new revision.");
  assert.equal(asked.turn.user.transcriptRevision, undefined, "readTurn returns no revision stamps.");
  const added = await changes(start);
  assert.equal(added.revision, asked.revision, "readChangesAfter gives the record's revision.");
  assert.deepEqual(added.turns.map(turn => turn.turnId), [turnId], "readChangesAfter reads only the turns written after the revision.");
  assert.deepEqual(added.turns[0].user.transcriptRevision, { added: asked.revision, changed: asked.revision },
    "A message keeps the revisions that added and changed it, as saved.");
  const unchanged = await storage.write(scope, async transaction => {
    await transaction.appendMessage(turnId, question);
    return transaction.readRevision();
  });
  assert.equal(unchanged, asked.revision,
    "A write that changes nothing keeps the revision, so a revision read in it is one the saved stamps hold.");
  assert.equal(await storage.read(scope, transaction => transaction.readRevision()), asked.revision);
  const edited = { ...question, text: "An edited question" };
  await storage.write(scope, transaction => transaction.appendMessage(turnId, edited));
  const corrected = await changes(asked.revision);
  assert.ok(corrected.revision > asked.revision);
  assert.deepEqual(corrected.turns.map(turn => turn.turnId), [turnId]);
  assert.deepEqual(corrected.turns[0].user.transcriptRevision, { added: asked.revision, changed: corrected.revision },
    "A changed message keeps the revision that added it.");
  await assert.rejects(storage.write(scope, async transaction => {
    await transaction.appendMessage(turnId, { ...question, text: "Uncommitted" });
    throw new Error("contract-rollback");
  }), /contract-rollback/);
  assert.equal(await storage.read(scope, transaction => transaction.readRevision()), corrected.revision, "A failed write keeps the revision.");
  await storage.write(scope, transaction => transaction.updateTurnMetadata(turnId, { product: { revised: true } }));
  const marked = await changes(corrected.revision);
  assert.deepEqual(marked.turns.map(turn => turn.turnId), [turnId], "A turn's metadata change is a change to the turn.");
  assert.deepEqual((await read(turnId)).turn.metadata, { product: { revised: true } }, "readTurn returns no revision stamps in metadata.");
  assert.deepEqual((await changes(marked.revision)).turns, [], "Nothing changed after the last revision.");
  assert.equal((await changes(-1)).turns.length, (await storage.read(scope, transaction => transaction.listTurnIds())).length,
    "readChangesAfter(-1) reads every turn.");
  await assert.rejects(changes(-2), TypeError);
}

/**
 * When the storage keeps turn leases (readTurnLease and writeTurnLease), as a storage several servers share must: a
 * conversation starts with none, a write is saved only over the version it names (0 for none) and saves the next one,
 * exactly one of two writes over one version is saved, and leases stay scoped and detached.
 */
async function verifyTurnLeases(storage, scope, other) {
  // readable-check: allow method-probe - optional operation: only a storage that keeps turn leases has them checked
  if (typeof storage.readTurnLease !== "function" || typeof storage.writeTurnLease !== "function") return;
  assert.equal(await storage.readTurnLease(scope), null, "A conversation starts without a turn lease.");
  assert.equal(await storage.writeTurnLease(scope, 0, { holder: "turn-a", expiresAt: 1 }), true, "The first lease is written over version 0.");
  assert.equal(await storage.writeTurnLease(scope, 0, { holder: "turn-b", expiresAt: 2 }), false, "A write over a version no longer saved writes nothing.");
  assert.deepEqual(await storage.readTurnLease(scope), { version: 1, lease: { holder: "turn-a", expiresAt: 1 } });
  const written = await Promise.all([storage.writeTurnLease(scope, 1, { holder: "turn-c" }), storage.writeTurnLease(scope, 1, { holder: "turn-d" })]);
  assert.equal(written.filter(Boolean).length, 1, "Of two writes over one version, exactly one is saved.");
  const saved = await storage.readTurnLease(scope);
  assert.equal(saved.version, 2);
  saved.lease.holder = "client edit";
  assert.notEqual((await storage.readTurnLease(scope)).lease.holder, "client edit", "Reads must be detached snapshots.");
  assert.equal(await storage.readTurnLease(other), null, "Turn leases must remain scoped.");
}

/** Run against an app's isolated adapter fixture; never point this at production data. */
export async function verifyConversationStorageContract(storage, { runtime = false } = {}) {
  const transcript = createConversationTranscript({ storage, clock: () => new Date("2026-01-01T00:00:00Z") });
  const scope = "actor-a:workspace-a:conversation-a";
  const other = "actor-b:workspace-a:conversation-a";
  const attachment = { id: "file-a", name: "notes.txt" };
  const input = { messageId: "request-a", text: "First question", attachments: [attachment] };
  const writes = await Promise.all(Array.from({ length: 5 }, () => transcript.writeConversationUserMessage(scope, input)));
  assert.equal(writes.filter(Boolean).length, 1, "A retried message must create exactly one turn.");
  const first = (await transcript.readConversationLog(scope))[0];
  assert.equal(first.user.messageId, input.messageId);
  assert.deepEqual(first.user.attachments, [attachment]);
  assert.deepEqual(await transcript.readConversationLog(other), [], "Scopes must be isolated.");
  await transcript.writeConversationThinkingMessage(scope, { messageId: "thinking-a", text: "Thinking" });
  await transcript.writeConversationCommentaryMessage(scope, { messageId: "commentary-a", text: "Checking" });
  await transcript.writeConversationAssistantMessage(scope, { messageId: "answer-a", text: "Initial answer" });
  await transcript.upsertConversationAssistantMessage(scope, { turnId: first.turnId, text: "Partial answer" });
  await transcript.upsertConversationAssistantMessage(scope, { turnId: first.turnId, text: "Final answer" });
  const idsBeforeUnknown = await storage.read(scope, transaction => transaction.listTurnIds());
  await assert.rejects(transcript.upsertConversationAssistantMessage(scope, { turnId: "999999", text: "Answer to no request" }),
    /does not exist/, "Final replacement must reject a turn that does not exist.");
  assert.deepEqual(await storage.read(scope, transaction => transaction.listTurnIds()), idsBeforeUnknown,
    "A refused final replacement must not create a turn.");
  await transcript.writeConversationUserMessage(scope, { messageId: "request-b", text: "Second question" });
  const latest = await transcript.readConversationLogPage(scope, { limit: 1 });
  assert.equal(latest.conversationLog[0].user.text, "Second question");
  assert.equal(latest.pagination.hasMoreBefore, true);
  const older = await transcript.readConversationLogPage(scope, { limit: 1, beforeTurnId: latest.pagination.nextBeforeTurnId });
  assert.equal(older.pagination.hasMoreBefore, false);
  assert.equal(older.conversationLog[0].turnId, first.turnId);
  assert.equal(older.conversationLog[0].assistant.text, "Final answer");
  assert.equal(older.conversationLog[0].assistant.messageId, "answer-a", "Final replacement preserves message identity.");
  assert.deepEqual(older.conversationLog[0].messages.map((message) => message.role), ["user", "thinking", "commentary", "assistant"]);
  older.conversationLog[0].user.text = "Client mutation";
  assert.equal((await transcript.readConversationLog(scope))[0].user.text, "First question", "Reads must be detached snapshots.");
  const facts = await storage.read(scope, turnFactsAndReads);
  if (facts) assert.deepStrictEqual(facts.listed, facts.read, "listTurnFacts() gives each turn's facts, as readTurn holds it, in listTurnIds order.");
  if (runtime) {
    const retainedMetadata = (await storage.read(scope, transaction => transaction.readTurn(first.turnId))).metadata || {};
    await storage.write(scope, async transaction => {
      for (const method of ["readMetadata", "writeMetadata", "updateTurnMetadata"]) {
        assert.equal(typeof transaction[method], "function", `Runtime storage requires ${method}().`);
      }
      await transaction.writeMetadata({ runtime: { receipt: "accepted" } });
      await transaction.updateTurnMetadata(first.turnId, { product: { retained: true } });
      await transaction.updateTurnMetadata(first.turnId, { runtime: { status: "complete" } });
    });
    const before = await storage.read(scope, async transaction => ({
      metadata: await transaction.readMetadata(), turn: await transaction.readTurn(first.turnId), ids: await transaction.listTurnIds()
    }));
    assert.deepEqual(before.metadata, { runtime: { receipt: "accepted" } });
    assert.deepEqual(before.turn.metadata, { ...retainedMetadata, product: { retained: true }, runtime: { status: "complete" } });
    assert.deepEqual(await storage.read(other, transaction => transaction.readMetadata()), {}, "Metadata must remain scoped.");
    const detached = await storage.read(scope, transaction => transaction.readMetadata());
    detached.runtime.receipt = "client edit";
    assert.deepEqual(await storage.read(scope, transaction => transaction.readMetadata()), before.metadata);
    await assert.rejects(storage.write(scope, async transaction => {
      await transaction.writeMetadata({ runtime: { receipt: "uncommitted" } });
      await transaction.updateTurnMetadata(first.turnId, { runtime: { status: "uncommitted" } });
      await transaction.appendMessage(await transaction.nextTurnId(), { role: "user", messageId: "uncommitted", text: "Uncommitted", at: "2026-01-01T00:00:00Z" });
      throw new Error("contract-rollback");
    }), /contract-rollback/);
    const after = await storage.read(scope, async transaction => ({
      metadata: await transaction.readMetadata(), turn: await transaction.readTurn(first.turnId), ids: await transaction.listTurnIds()
    }));
    assert.deepEqual(after, before, "Failed runtime writes must preserve transcript and metadata together.");
    if (facts) {
      let changed = null;
      await assert.rejects(storage.write(scope, async transaction => {
        await transaction.appendMessage(await transaction.nextTurnId(), { role: "system", messageId: "facts-a", text: "Application request",
          at: "2026-01-01T00:00:00Z", turnMetadata: { runtime: { origin: "application", completedEnvelope: true } } });
        await transaction.appendMessage(await transaction.nextTurnId(), { role: "thinking", messageId: "facts-b", text: "Reasoning", at: "2026-01-01T00:00:01Z" });
        await transaction.updateTurnMetadata(first.turnId, { runtime: { origin: "application", completedEnvelope: true } });
        changed = await turnFactsAndReads(transaction);
        throw new Error("contract-rollback");
      }), /contract-rollback/);
      assert.deepStrictEqual(changed.listed, changed.read, "listTurnFacts() in a write includes its uncommitted turns and metadata.");
      assert.deepStrictEqual(changed.listed.slice(-2).map(({ roles, completedEnvelope }) => ({ roles, completedEnvelope })),
        [{ roles: ["system"], completedEnvelope: true }, { roles: [], completedEnvelope: false }]);
      assert.equal(changed.listed[0].completedEnvelope, true, "listTurnFacts() reads a turn's completed envelope marker.");
      const committed = await storage.read(scope, turnFactsAndReads);
      assert.deepStrictEqual(committed.listed, committed.read, "listTurnFacts() still agrees with readTurn after a rolled-back write.");
      assert.equal(committed.listed.length, before.ids.length);
    }
    const ids = before.ids;
    const later = await storage.read(scope, async transaction => ({
      all: await transaction.readTurnsAfter(""), after: await transaction.readTurnsAfter(first.turnId),
      each: await Promise.all(ids.map(id => transaction.readTurn(id))), summary: await transaction.readSummary()
    }));
    assert.deepEqual(later.all, later.each, "readTurnsAfter(\"\") reads every turn in order.");
    assert.deepEqual(later.after, later.each.slice(1), "readTurnsAfter reads only the turns after the given one.");
    assert.equal(later.summary, null, "A conversation starts without a summary.");
    const summary = { text: "The person asked a first question.", throughTurnId: first.turnId };
    await storage.write(scope, transaction => transaction.writeSummary(summary));
    assert.deepEqual(await storage.read(scope, transaction => transaction.readSummary()), summary);
    assert.equal(await storage.read(other, transaction => transaction.readSummary()), null, "Summaries must remain scoped.");
    const detachedSummary = await storage.read(scope, transaction => transaction.readSummary());
    detachedSummary.text = "client edit";
    await assert.rejects(storage.write(scope, async transaction => {
      await transaction.writeSummary({ text: "Uncommitted", throughTurnId: ids.at(-1) });
      throw new Error("contract-rollback");
    }), /contract-rollback/);
    assert.deepEqual(await storage.read(scope, transaction => transaction.readSummary()), summary,
      "Failed runtime writes must preserve the summary.");
    await verifyRuntimeRefusals(storage, scope, { turnId: first.turnId, summary });
    await verifyRevisions(storage, scope);
    await verifyTurnLeases(storage, scope, other);
    // An answer keeps the withdrawn draft it replaced, and an answer that replaces it later carries only its own (in the
    // other scope, whose checks are done, so the first keeps the turns its callers count).
    const draft = { text: "I've booked Friday at ten.", check: "unsupported" };
    const drafted = await storage.write(other, async transaction => {
      const turnId = await transaction.nextTurnId();
      await transaction.appendMessage(turnId, { role: "user", messageId: "request-draft", text: "Book Friday.", at: "2026-01-01T00:00:02Z" });
      await transaction.replaceAssistant(turnId, { role: "assistant", messageId: "request-draft:reply-1", text: "Friday is booked.",
        at: "2026-01-01T00:00:03Z", withdrawn: draft });
      return turnId;
    });
    const answerOf = turn => turn.messages.find(message => message.role === "assistant");
    assert.deepEqual(answerOf(await storage.read(other, transaction => transaction.readTurn(drafted))).withdrawn, draft,
      "An answer keeps its withdrawn draft.");
    await transcript.upsertConversationAssistantMessage(other, { turnId: drafted, text: "Friday at ten is booked." });
    const replaced = answerOf(await storage.read(other, transaction => transaction.readTurn(drafted)));
    assert.equal(replaced.text, "Friday at ten is booked.");
    assert.equal(Object.hasOwn(replaced, "withdrawn"), false, "A replaced answer carries only its own withdrawn draft.");
  }
  return { scope, other, transcript };
}
