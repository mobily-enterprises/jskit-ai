import assert from "node:assert/strict";
import test from "node:test";
import { createConversationTranscript } from "../src/server/conversation/transcript.js";
import {
  projectStoredPersistentConversation,
  readPersistentConversation,
  startPersistentConversationTurn
} from "../src/server/conversation/providers/scoped.js";
import { longConversationRecord, measuredConversationStorage } from "./fixtures/longConversation.js";

// A scoped (temporary) conversation's turn start, and every read of its native output, cost what is new since the
// record's native output cursor, never the whole saved transcript or native conversation: the same transcript turns
// and native messages at 50 turns as at 5,000. A record without a cursor reconciles in full once and keeps one.

const SMALL = 50;
const LARGE = 5_000;
const id = index => String(index).padStart(6, "0");
// A read whose snapshot shows none of the chat's messages, as a turn start's own read: what it costs is its reconcile.
const RECONCILE = Object.freeze({ messageWindow: Object.freeze({ limit: 0 }) });

/**
 * A native conversation as an engine keeps it, its messages in order. A read honours the cursor as engines do: given
 * `after`, it returns the messages from the cursor's message on when that message is still at its settled place, with
 * `fromCursor`, and otherwise all of them. Output that answers a request (`request`) names it, as Claude's does, only
 * when the read's request ids hold it, and "" otherwise; other output names none, as Codex's and OpenCode's.
 * @param {object[]} messages
 */
function nativeConversation(messages) {
  const native = { messages, returned: 0, inputs: [], status: "completed", admitted: [] };
  const key = message => message?.outputId || message?.id || "";
  native.read = (input) => {
    native.inputs.push(input);
    const at = input.after?.lastId ? input.after.settled - 1 : -1;
    const fromCursor = at >= 0 && key(native.messages[at]) === input.after.lastId;
    const shown = (fromCursor ? native.messages.slice(at) : native.messages).map(({ request, ...message }) =>
      request === undefined ? message
        : { ...message, requestMessageId: (input.requestMessageIds || []).includes(request) ? request : "" });
    native.returned += shown.length;
    return { status: native.status, runId: "run", messages: shown, ...(fromCursor ? { fromCursor: true } : {}),
      admitted: native.admitted.includes(input.messageId) };
  };
  return native;
}

/** The native output a saved long conversation's engine holds: each turn's reasoning and answer, all saved. */
function savedNativeOutput(size) {
  return Array.from({ length: size }, (_, index) => [
    { id: `${id(index + 1)}-thinking`, role: "thinking", text: `Reasoning ${index + 1}`, complete: true },
    { id: `${id(index + 1)}-assistant`, role: "assistant", text: `Answer ${index + 1}`, complete: true }
  ]).flat();
}

/**
 * A host's scoped conversation over JSKIT's storage, `size` answered turns long, bound to the native conversation
 * "native" that holds their output. The record has no cursor unless `record` gives one.
 * @param {number} size
 * @param {object} [record]
 */
function scopedChat(size, record = {}) {
  const measured = measuredConversationStorage({ chat: longConversationRecord(size) });
  const transcript = createConversationTranscript({ storage: measured.storage });
  const natives = { native: nativeConversation(savedNativeOutput(size)) };
  let saved = { conversationId: "chat", providerConversationId: "native", messageId: `${id(size)}-user`,
    status: "completed", runId: "run", ...record };
  const saves = [];
  const host = {
    sessionId: "session",
    context: {},
    store: {
      // The scoped store's transcript is its conversation's, whatever scope it is given.
      ...Object.fromEntries(Object.entries(transcript).map(([name, operation]) => [name, (_scope, ...input) => operation("chat", ...input)])),
      conversationStorage: {
        read: (_scope, operation) => measured.storage.read("chat", operation),
        write: (_scope, operation) => measured.storage.write("chat", operation)
      },
      readConversationStream: () => ({ messages: [] }),
      completeConversationStreamMessage() {},
      clearConversationStream: () => ({ messages: [] })
    },
    operations: {
      readConversation: async (_sessionId, input) => natives[input.conversationId].read(input),
      async createConversation() {
        natives["native-2"] = nativeConversation([]);
        return { conversationId: "native-2" };
      },
      async startConversationTurn(_sessionId, input) {
        natives[input.conversationId].admitted.push(input.messageId);
        return { runId: `run-${input.messageId}`, status: "inProgress" };
      }
    },
    records: {
      input: (value, input = {}) => ({ messageId: value.messageId, ...input, conversationId: value.providerConversationId, persistent: true }),
      read: async () => saved,
      async save(_context, _value, patch) {
        saves.push(patch);
        saved = { ...saved, ...patch };
        return saved;
      },
      async bind(_context, _value, patch) {
        saved = { ...saved, ...patch };
        return saved;
      }
    },
    receipts: { persisted: () => true, afterAdmission: () => false, pending: () => null },
    projection: {
      context: (context) => context,
      messageScope: (_context, scope) => scope,
      message: (message) => message,
      messageMetadata: () => ({}),
      // A host's snapshot: its record, the native response and the messages shown, as Vibe64's.
      snapshot: ({ record, response, messages }) => ({ ...record, ...response, messages })
    },
    publish: async () => {},
    prepare: {
      selection: async (_sessionId, _input, _record, _steering, context) => ({ settings: {}, assistantSelection: {}, context, creation: {} }),
      message: async (_sessionId, input) => ({ receipt: { messageId: input.messageId, text: input.message }, presentation: {}, input: {} })
    }
  };
  const read = (options = {}) => readPersistentConversation({ ...host, record: saved, ...options });
  /** What `operation` costs: the transcript turns it reads and the native messages its reads return. */
  async function cost(operation) {
    measured.reset();
    const returned = Object.values(natives).reduce((total, native) => total + native.returned, 0);
    const result = await operation();
    return { result, reads: measured.counted.reads,
      returned: Object.values(natives).reduce((total, native) => total + native.returned, 0) - returned };
  }
  return { transcript, natives, host, saves, read, cost, record: () => saved };
}

test("a scoped conversation's turn start reads the same transcript turns and native messages at 50 turns as at 5,000", async () => {
  const costs = {};
  for (const size of [SMALL, LARGE]) {
    const chat = scopedChat(size);
    await chat.read();
    const { result, ...cost } = await chat.cost(() => startPersistentConversationTurn({ ...chat.host, record: chat.record(),
      input: { messageId: "next", message: "And the next check?" } }));
    costs[size] = cost;
    assert.equal(result.delivered, true);
    assert.equal(chat.record().messageId, "next");
  }
  assert.ok(costs[LARGE].reads < SMALL, `The turn start read ${costs[LARGE].reads} turns of ${LARGE}.`);
  assert.deepEqual(costs[LARGE], costs[SMALL], `A turn start cost ${JSON.stringify(costs[SMALL])} at ${SMALL} turns and ${JSON.stringify(costs[LARGE])} at ${LARGE}.`);
});

test("a chat saved before its record had a native output cursor reconciles in full once, keeps the cursor, and reads only after it next", async () => {
  const size = 200;
  const chat = scopedChat(size);
  const first = await chat.cost(() => chat.read(RECONCILE));
  assert.ok(first.reads >= size, "Without a cursor the read checks every saved turn.");
  assert.equal(first.returned, 2 * size);
  assert.deepEqual(chat.record().nativeOutput, { conversationId: "native", settled: 2 * size, lastId: `${id(size)}-assistant` });
  const saves = chat.saves.length;
  const second = await chat.cost(() => chat.read(RECONCILE));
  assert.deepEqual(chat.natives.native.inputs.at(-1).after, { settled: 2 * size, lastId: `${id(size)}-assistant` });
  assert.equal(second.returned, 1, "The engine returned only the cursor's own message.");
  assert.ok(second.reads < size / 4, `The second read checked ${second.reads} saved turns of ${size}.`);
  assert.equal(chat.saves.length, saves, "A read with nothing new saves nothing.");
});

test("output a native history gains before its cursor is still saved, through one full reconcile", async () => {
  const chat = scopedChat(SMALL);
  await chat.read();
  chat.natives.native.messages.splice(40, 0, { id: "inserted", role: "assistant", text: "An answer the engine filed earlier", complete: true });
  const { reads } = await chat.cost(() => chat.read(RECONCILE));
  assert.ok(reads >= SMALL, "The shifted cursor made the read check every saved turn.");
  assert.equal(await chat.transcript.conversationMessageIdExists("chat", "inserted"), true);
  assert.deepEqual(chat.record().nativeOutput, { conversationId: "native", settled: 2 * SMALL + 1, lastId: `${id(SMALL)}-assistant` });
});

test("a late reply to a request older than the request window is saved in that request's turn", async () => {
  const chat = scopedChat(SMALL);
  await chat.read();
  chat.natives.native.messages.push({ id: "late", role: "commentary", text: "The older check finished too.", complete: true, request: `${id(10)}-user` });
  await chat.read();
  const turn = (await chat.transcript.readConversationLog("chat")).find(item => item.turnId === id(10));
  assert.deepEqual(turn.commentary.map(message => message.text), ["The older check finished too."]);
  assert.equal(chat.record().nativeOutput.lastId, "late");
  const after = await chat.cost(() => chat.read(RECONCILE));
  assert.ok(after.reads < SMALL, "Once saved, the late reply is behind the cursor.");
});

test("a steer's tail keeps the cursor before output still being written, saves it once complete, and saves nothing twice", async () => {
  const chat = scopedChat(SMALL);
  await chat.read();
  const native = chat.natives.native;
  const cursor = chat.record().nativeOutput;
  native.status = "inProgress";
  native.messages.push({ id: "looking", role: "commentary", text: "Looking at the report.", complete: true },
    { id: "answer", role: "assistant", text: "The first fail", complete: false });
  // The person steers the running turn; its output goes on after the steer.
  await chat.transcript.writeConversationUserMessage("chat", { messageId: "steer", text: "Only the failing checks, please." });
  await chat.host.records.save({}, chat.record(), { messageId: "steer", status: "inProgress" });
  native.messages.push({ id: "steered", role: "commentary", text: "Narrowing to the failing checks.", complete: true });
  await chat.read();
  assert.deepEqual(chat.record().nativeOutput, { ...cursor, settled: cursor.settled + 1, lastId: "looking" },
    "The cursor waits before the answer still being written.");
  native.messages[native.messages.length - 2] = { id: "answer", role: "assistant", text: "The failing checks are lint and types.", complete: true };
  native.messages.push({ id: "done", role: "assistant", text: "Both are fixed.", complete: true });
  native.status = "completed";
  await chat.read();
  const saved = (await chat.transcript.readConversationLog("chat")).flatMap(turn => turn.messages).map(message => message.messageId);
  for (const messageId of ["looking", "answer", "steered", "done"]) {
    assert.equal(saved.filter(item => item === messageId).length, 1, `${messageId} is saved once.`);
  }
  assert.deepEqual(chat.record().nativeOutput, { ...cursor, settled: cursor.settled + 4, lastId: "done" });
});

test("a new native conversation starts its cursor empty: its output is saved without a full reconcile", async () => {
  const costs = {};
  for (const size of [SMALL, LARGE]) {
    const chat = scopedChat(size, { providerConversationId: "", nativeOutput: { conversationId: "native", settled: 2 * size,
      lastId: `${id(size)}-assistant` } });
    await startPersistentConversationTurn({ ...chat.host, record: chat.record(), input: { messageId: "next", message: "Start again" } });
    assert.deepEqual(chat.record().nativeOutput, { conversationId: "native-2", settled: 0, lastId: "" });
    chat.natives["native-2"].messages.push({ id: "fresh", role: "assistant", text: "A fresh answer.", complete: true });
    const { result: _result, ...cost } = await chat.cost(() => chat.read(RECONCILE));
    costs[size] = cost;
    assert.equal(await chat.transcript.conversationMessageIdExists("chat", "fresh"), true);
    // The request the read found admitted stays so once later reads no longer reach its native turn.
    assert.deepEqual(chat.record().nativeOutput, { conversationId: "native-2", settled: 1, lastId: "fresh", admittedMessageId: "next" });
  }
  assert.deepEqual(costs[LARGE], costs[SMALL], `The first read cost ${JSON.stringify(costs[SMALL])} at ${SMALL} turns and ${JSON.stringify(costs[LARGE])} at ${LARGE}.`);
});

test("a snapshot's message window reads only the turns its messages come from, the same at 50 turns as at 5,000", async () => {
  const costs = {};
  for (const size of [SMALL, LARGE]) {
    const chat = scopedChat(size);
    await chat.read();
    const newest = await chat.cost(() => chat.read({ messageWindow: { limit: 12 } }));
    assert.equal(newest.result.messages.length, 12);
    assert.equal(newest.result.messages.at(-1).id, `${id(size)}-assistant`);
    assert.equal(newest.result.earlierMessages, true);
    const before = newest.result.messages[0].id;
    const earlier = await chat.cost(() => chat.read({ messageWindow: { beforeMessageId: before, limit: 12 } }));
    assert.equal(earlier.result.messages.at(-1).id, `${id(size - 4)}-assistant`, "The earlier window ends just before the cursor.");
    assert.equal(earlier.result.messages.length, 12);
    const stored = await chat.cost(() => projectStoredPersistentConversation({ ...chat.host, record: chat.record(),
      messageWindow: { limit: 12 } }));
    assert.deepEqual(stored.result.messages.map(message => message.id), newest.result.messages.map(message => message.id));
    const none = await chat.cost(() => chat.read({ messageWindow: { limit: 0 } }));
    assert.deepEqual(none.result.messages, []);
    const missing = await chat.read({ messageWindow: { beforeMessageId: "gone", limit: 12 } });
    assert.equal(missing.missingMessageCursor, true);
    costs[size] = [newest, earlier, stored, none].map(({ result: _result, ...cost }) => cost);
  }
  assert.ok(costs[LARGE].every(cost => cost.reads < SMALL), `The windows read ${JSON.stringify(costs[LARGE])} at ${LARGE} turns.`);
  assert.deepEqual(costs[LARGE], costs[SMALL], `The windows cost ${JSON.stringify(costs[SMALL])} at ${SMALL} turns and ${JSON.stringify(costs[LARGE])} at ${LARGE}.`);
});

test("a turn start whose delivery is uncertain still answers with the chat's messages, its request among them", async () => {
  const chat = scopedChat(SMALL);
  await chat.read();
  const whole = (await projectStoredPersistentConversation({ ...chat.host, record: chat.record() })).messages.length;
  const native = chat.natives.native;
  const read = native.read;
  chat.host.operations.startConversationTurn = async () => {
    native.read = () => { throw new Error("Native history unavailable"); };
    throw new Error("Native acknowledgement lost");
  };
  const result = await startPersistentConversationTurn({ ...chat.host, record: chat.record(),
    input: { messageId: "next", message: "And the next check?" } });
  native.read = read;
  assert.deepEqual([result.ok, result.delivered, result.status, result.readError], [false, false, "uncertain", true]);
  assert.equal(result.messages.length, whole + 1, "Its answer shows the chat as a read without a window does.");
  assert.equal(result.messages.at(-1).id, "next");
});
