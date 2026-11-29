import { isDeepStrictEqual } from "node:util";
import { createConversationStorage } from "../../src/server/conversation/storage.js";

const sentence = "The build finished, and the report lists each failing check with the file it names. ";

/** Saved text of `length` characters, distinct per message. */
function prose(label, length) {
  return `${label}: ${sentence.repeat(Math.ceil(length / sentence.length))}`.slice(0, length);
}

/**
 * A long chat saved before any runtime opened it: `turnCount` answered questions of about 1.6 KB, each a question,
 * its reasoning and its answer, with a summary through all but the last three turns, as a compacted chat keeps.
 * @param {number} turnCount
 */
export function longConversationRecord(turnCount) {
  const turns = new Map();
  for (let index = 1; index <= turnCount; index += 1) {
    const turnId = String(index).padStart(6, "0");
    const at = offset => new Date(Date.UTC(2026, 0, 1) + index * 60_000 + offset * 1000).toISOString();
    turns.set(turnId, { messages: [
      { role: "user", text: prose(`${turnId} user`, 300), messageId: `${turnId}-user`, at: at(0) },
      { role: "thinking", text: prose(`${turnId} thinking`, 400), messageId: `${turnId}-thinking`, at: at(1) },
      { role: "assistant", text: prose(`${turnId} assistant`, 900), messageId: `${turnId}-assistant`, at: at(2) }
    ] });
  }
  return { turns, metadata: {}, summary: { text: "The earlier questions were about the build report.",
    throughTurnId: String(turnCount - 3).padStart(6, "0") } };
}

// The UTF-8 bytes a row store writes for a save: the record's metadata when it changed, and each turn the save
// changed or added (a transaction copies only the turns it changes, so an unchanged turn is the saved one itself).
function bytesWritten(previous, next) {
  let bytes = isDeepStrictEqual(previous?.metadata, next.metadata) ? 0 : Buffer.byteLength(JSON.stringify(next.metadata ?? {}));
  for (const [turnId, turn] of next.turns) {
    if (previous?.turns.get(turnId) !== turn) bytes += Buffer.byteLength(JSON.stringify(turn));
  }
  return bytes;
}

/**
 * The built-in storage over saved records, one per scope, `records` holding the first. It counts the turns its
 * transactions copy out (readTurn, readTurnsAfter and readChangesAfter) and the bytes each save writes.
 * @param {Record<string, object>} records
 */
export function measuredConversationStorage(records) {
  const saved = new Map(Object.entries(records));
  const counted = { reads: 0, bytes: 0 };
  const storage = createConversationStorage({
    readRecord: scope => saved.get(scope) || { turns: new Map(), metadata: {} },
    writeRecord: (scope, record) => {
      counted.bytes += bytesWritten(saved.get(scope), record);
      saved.set(scope, record);
    },
    deleteRecord: scope => { saved.delete(scope); }
  });
  const counting = transaction => ({ ...transaction,
    readTurn: async id => { counted.reads += 1; return transaction.readTurn(id); },
    readTurnsAfter: async id => { const turns = await transaction.readTurnsAfter(id); counted.reads += turns.length; return turns; },
    ...(transaction.readChangesAfter ? { readChangesAfter: async (...input) => {
      const changes = await transaction.readChangesAfter(...input);
      counted.reads += changes.turns.length;
      return changes;
    } } : {})
  });
  return {
    counted,
    /** What the next operations cost, from zero. */
    reset() { counted.reads = 0; counted.bytes = 0; },
    storage: Object.freeze({
      read: (scope, operation) => storage.read(scope, transaction => operation(counting(transaction))),
      write: (scope, operation) => storage.write(scope, transaction => operation(counting(transaction))),
      deleteConversation: scope => storage.deleteConversation(scope)
    })
  };
}

/**
 * What each of two sends costs at a short and a long history: the first, which joins the saved chat, and the
 * second, which returns to it. `prepare(measured, record)` opens the conversation on the measured storage and
 * returns `send(messageId)`, which sends one message and waits for its answer.
 * @param {(measured: ReturnType<typeof measuredConversationStorage>, record: object) => Promise<(messageId: string) => Promise<void>>} prepare
 * @param {number[]} [sizes]
 * @param {string} [scope] The conversation's id.
 */
export async function sendCostAt(prepare, sizes = [500, 12_000], scope = "conversation") {
  const costs = [];
  for (const size of sizes) {
    const record = longConversationRecord(size);
    const measured = measuredConversationStorage({ [scope]: record });
    const send = await prepare(measured, record);
    const cost = { turns: size };
    for (const phase of ["joining", "returning"]) {
      measured.reset();
      await send(phase);
      cost[phase] = { reads: measured.counted.reads, bytes: measured.counted.bytes };
    }
    costs.push(cost);
  }
  return costs;
}

/** The costs of `sendCostAt` without the history size, which must be all that differs between them. */
export function withoutSize({ turns: _turns, ...cost }) {
  return cost;
}
