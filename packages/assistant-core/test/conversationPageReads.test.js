import assert from "node:assert/strict";
import test from "node:test";
import { createConversationStorage } from "../src/server/conversation/storage.js";
import { createConversationTranscript } from "../src/server/conversation/transcript.js";

const sentence = "The build finished, and the report lists each failing check with the file it names. ";

/** Saved text of `length` characters, distinct per message. */
function prose(label, length) {
  return `${label}: ${sentence.repeat(Math.ceil(length / sentence.length))}`.slice(0, length);
}

/**
 * A long chat as a busy workspace saves it, about three and a half messages and 1.8 KB of text a
 * turn: mostly questions with reasoning, progress and an answer, plus application turns, internal
 * completed envelopes and turns that only look like them, reasoning-only turns, a rewound turn,
 * native continuation replies, a turn without messages and an unanswered question at the end.
 */
function chatRecord(turnCount) {
  const turns = new Map();
  for (let index = 1; index <= turnCount; index += 1) {
    const turnId = String(index).padStart(6, "0");
    let offset = 0;
    const message = (role, length, fields = {}) => ({ role, text: prose(`${turnId} ${role}`, length),
      messageId: `${turnId}-${role}-${offset}`, at: new Date(Date.UTC(2026, 0, 1) + index * 60_000 + (offset++) * 1000).toISOString(), ...fields });
    const kind = index % 20;
    let turn;
    if (index === turnCount) turn = { messages: [message("user", 300)] };
    else if (index % 500 === 250) turn = { messages: [] };
    else if (kind === 7) {
      turn = { messages: [message("system", 900), message("assistant", 1200)],
        metadata: { runtime: { origin: "application", completedEnvelope: true, status: "complete" } } };
    } else if (kind === 13) {
      turn = { messages: [message("system", 600), message("thinking", 400), message("assistant", 900)],
        metadata: { runtime: { origin: "application", status: "complete" } } };
    } else if (kind === 19) {
      turn = { messages: [message("system", 600), message("assistant", 900)],
        metadata: { runtime: { origin: "application", completedEnvelope: "true" } } };
    } else if (kind === 17) turn = { messages: [message("thinking", 300)] };
    else if (kind === 5) {
      turn = { messages: [message("user", 300), message("thinking", 400), message("assistant", 200),
        message("thinking", 300), message("assistant", 900)] };
    } else {
      turn = { messages: [message("user", 300, index % 9 ? {} : { attachments: [{ attachmentId: `file-${index}` }] }),
        message("thinking", 400), ...(kind % 2 ? [message("commentary", 200)] : []), message("assistant", 900)],
      ...(kind === 3 ? { metadata: { runtime: { status: "complete", supersededBy: "segment-b" } } } : {}),
      ...(kind === 11 ? { metadata: { runtime: { origin: "user", completedEnvelope: true } } } : {}) };
    }
    turns.set(turnId, turn);
  }
  return { turns, metadata: {} };
}

/**
 * The built-in storage over a saved record. It counts the turns transactions copy through readTurn
 * and, with `hideFacts`, offers transactions without listTurnFacts, as an adapter that lacks it.
 */
function countedStorage(record, { hideFacts = false } = {}) {
  const storage = createConversationStorage({
    readRecord: () => record,
    writeRecord: () => { throw new Error("The fixture chat is read-only."); },
    deleteRecord: () => { throw new Error("The fixture chat is read-only."); }
  });
  const counted = { reads: 0 };
  const read = (scope, operation) => storage.read(scope, transaction => {
    const { listTurnFacts: _hidden, ...withoutFacts } = transaction;
    return operation({ ...(hideFacts ? withoutFacts : transaction),
      readTurn: id => { counted.reads += 1; return transaction.readTurn(id); } });
  });
  return { counted, transcript: createConversationTranscript({ storage: { read, write: storage.write } }) };
}

// The 12,000-turn chat two tests read, built once with the file so their time limits cover only their page reads; the
// storage over it refuses writes, so neither can change it for the other.
const longChat = chatRecord(12_000);

const pageModes = [{ pageUnit: "messages" }, { presentation: true }, { presentation: true, pageUnit: "messages" }, {}];

/** Every page of the chat, newest first, following each page's cursor. */
async function walk(transcript, query) {
  const pages = [];
  let beforeTurnId = "";
  do {
    const page = await transcript.readConversationLogPage("chat", { ...query, beforeTurnId });
    pages.push(page);
    beforeTurnId = page.pagination.nextBeforeTurnId;
  } while (beforeTurnId && pages.length <= 5_000);
  return pages;
}

for (const turnCount of [40, 12_000]) {
  test(`a page read copies only the turns it returns, at ${turnCount} turns`, async () => {
    const { counted, transcript } = countedStorage(turnCount === 12_000 ? longChat : chatRecord(turnCount));
    for (const mode of pageModes) {
      let beforeTurnId = "";
      for (const position of ["newest", "next"]) {
        counted.reads = 0;
        const page = await transcript.readConversationLogPage("chat", { ...mode, limit: 20, beforeTurnId });
        const label = `${JSON.stringify(mode)} ${position} page of ${page.conversationLog.length} turns`;
        assert.ok(page.conversationLog.length > 0 && (position === "next" || page.pagination.hasMoreBefore), label);
        assert.equal(counted.reads, page.conversationLog.length, `${label} copied ${counted.reads} turns`);
        beforeTurnId = page.pagination.nextBeforeTurnId;
      }
    }
  });
}

test("the built-in storage lists each turn's page facts in listTurnIds order, as readTurn holds them", async () => {
  const record = chatRecord(300);
  const storage = createConversationStorage({ readRecord: () => record, writeRecord: () => {}, deleteRecord: () => {} });
  const expected = turn => ({
    turnId: turn.turnId,
    roles: ["system", "user", "assistant"].filter(role => turn[role]),
    hasMessages: Boolean(turn.system || turn.user || turn.assistant || turn.thinking.length || turn.commentary.length),
    completedEnvelope: turn.metadata?.runtime?.origin === "application" && turn.metadata.runtime.completedEnvelope === true
  });
  const factsAndTurns = async transaction => {
    const ids = await transaction.listTurnIds();
    return { ids, facts: await transaction.listTurnFacts(), turns: await Promise.all(ids.map(id => transaction.readTurn(id))) };
  };
  const saved = await storage.read("chat", factsAndTurns);
  assert.deepStrictEqual(saved.facts, saved.turns.map(expected));
  assert.deepEqual(saved.facts.map(fact => fact.turnId), saved.ids);
  assert.deepEqual(new Set(saved.facts.map(fact => fact.roles.join("+"))),
    new Set(["user+assistant", "system+assistant", "", "user"]), "the fixture holds each kind of turn");
  assert.equal(saved.facts.filter(fact => fact.completedEnvelope).length, 15);
  assert.equal(saved.facts.filter(fact => !fact.hasMessages).length, 1);

  let changed;
  await assert.rejects(storage.write("chat", async transaction => {
    await transaction.appendMessage(await transaction.nextTurnId(), { role: "system", text: "An application request", messageId: "late",
      at: "2026-02-01T00:00:00.000Z", turnMetadata: { runtime: { origin: "application", completedEnvelope: true } } });
    await transaction.appendMessage("000250", { role: "commentary", text: "Checking", messageId: "progress", at: "2026-02-01T00:00:01.000Z" });
    await transaction.updateTurnMetadata("000001", { runtime: { origin: "application", completedEnvelope: true } });
    changed = await factsAndTurns(transaction);
    throw new Error("fixture-rollback");
  }), /fixture-rollback/);
  assert.deepStrictEqual(changed.facts, changed.turns.map(expected), "facts read in a write include its own uncommitted changes");
  assert.deepStrictEqual(changed.facts.at(-1), { turnId: "000301", roles: ["system"], hasMessages: true, completedEnvelope: true });
  assert.deepStrictEqual(changed.facts[249], { turnId: "000250", roles: [], hasMessages: true, completedEnvelope: false });
  assert.equal(changed.facts[0].completedEnvelope, true);
  assert.deepStrictEqual((await storage.read("chat", factsAndTurns)).facts, saved.facts, "a rolled-back write leaves the saved facts");
});

for (const turnCount of [40, 300]) {
  test(`every page read from turn facts equals the page a read of every turn gives, at ${turnCount} turns`, async () => {
    const record = chatRecord(turnCount);
    const facts = countedStorage(record).transcript;
    const full = countedStorage(record, { hideFacts: true }).transcript;
    for (const limit of turnCount > 40 ? [7, 20, 0] : [1, 7, 20, 0]) {
      for (const mode of pageModes) {
        const query = { ...mode, limit };
        const pages = await walk(facts, query);
        assert.deepStrictEqual(pages, await walk(full, query), JSON.stringify(query));
        const turns = pages.flatMap(page => page.conversationLog);
        if (mode.presentation) {
          assert.ok(turns.every(turn => turn.metadata?.runtime?.completedEnvelope !== true || turn.metadata.runtime.origin !== "application"));
          assert.ok(turns.some(turn => turn.metadata?.runtime?.completedEnvelope === "true"), "a look-alike envelope stays visible");
          assert.ok(turns.some(turn => turn.metadata?.runtime?.origin === "user"), "a user turn's marker is not an envelope");
        }
        assert.ok(turns.some(turn => turn.metadata?.runtime?.supersededBy), "a rewound turn stays in the transcript's pages");
        if (mode.pageUnit === "messages" && limit === 7) {
          assert.ok(pages.some(page => page.pagination.nextBeforeTurnId.startsWith("message:")), "a page edge splits a turn");
          assert.ok(turns.some(turn => turn.paginationPartial), "a split turn is returned in parts");
        }
      }
    }
  });
}

// Its own timeout, about twice its longest (jskit test gives a test 10 s): 5.4 s in three green Verify runs (9 Dec 2026).
test("page reads from turn facts equal reads of every turn at 12,000 turns: first, middle, oldest and unknown cursors", { timeout: 15_000 }, async () => {
  const record = longChat;
  const facts = countedStorage(record).transcript;
  const full = countedStorage(record, { hideFacts: true }).transcript;
  const cursors = ["", "006001", `message:${JSON.stringify(["006001", "assistant"])}`, `message:${JSON.stringify(["006013", "system"])}`,
    "000003", `message:${JSON.stringify(["000002", "assistant"])}`, "006007", "999999", "message:not-json", `message:${JSON.stringify(["006001", "tool"])}`];
  for (const mode of pageModes) {
    for (const beforeTurnId of cursors) {
      const query = { ...mode, limit: 20, beforeTurnId };
      const page = await facts.readConversationLogPage("chat", query);
      assert.deepStrictEqual(page, await full.readConversationLogPage("chat", query), JSON.stringify(query));
      if (beforeTurnId === "000003") assert.equal(page.pagination.hasMoreBefore, false, "the oldest page");
    }
  }
});

test("an empty chat, and one whose turns are all internal, read as empty pages from turn facts", async () => {
  const internal = { turns: new Map([["000001", { messages: [{ role: "system", text: "Private request", messageId: "a", at: "2026-01-01T00:00:00.000Z" }],
    metadata: { runtime: { origin: "application", completedEnvelope: true } } }], ["000002", { messages: [] }]]), metadata: {} };
  for (const record of [{ turns: new Map(), metadata: {} }, internal]) {
    const facts = countedStorage(record).transcript;
    const full = countedStorage(record, { hideFacts: true }).transcript;
    for (const mode of pageModes.slice(0, 3)) {
      const page = await facts.readConversationLogPage("chat", { ...mode, limit: 20 });
      assert.deepStrictEqual(page, await full.readConversationLogPage("chat", { ...mode, limit: 20 }));
      if (mode.presentation || !record.turns.size) {
        assert.deepStrictEqual(page, { conversationLog: [], pagination: { ...(mode.pageUnit ? { pageUnit: "messages" } : {}), beforeTurnId: "",
          count: 0, hasMoreBefore: false, limit: 20, newestTurnId: "", nextBeforeTurnId: "", oldestTurnId: "", totalTurnCount: 0 } });
      }
    }
  }
});

test("a turns page leaves out a turn without messages before it cuts the page, so the page is full and the total counts only shown turns", async () => {
  const at = minute => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
  const record = { metadata: {}, turns: new Map([
    ["000001", { messages: [{ role: "user", text: "First", messageId: "u1", at: at(1) }, { role: "assistant", text: "One", messageId: "a1", at: at(2) }] }],
    ["000002", { messages: [{ role: "user", text: "Second", messageId: "u2", at: at(3) }, { role: "assistant", text: "Two", messageId: "a2", at: at(4) }] }],
    ["000003", { messages: [] }],
    ["000004", { messages: [{ role: "user", text: "Fourth", messageId: "u4", at: at(5) }] }]
  ]) };
  for (const hideFacts of [false, true]) {
    const { transcript } = countedStorage(record, { hideFacts });
    const page = await transcript.readConversationLogPage("chat", { limit: 2 });
    assert.deepEqual(page.conversationLog.map(turn => turn.turnId), ["000002", "000004"], `hideFacts: ${hideFacts}`);
    assert.equal(page.pagination.totalTurnCount, 3);
    assert.equal(page.pagination.nextBeforeTurnId, "000002");
    assert.equal(page.pagination.hasMoreBefore, true);
  }
});
