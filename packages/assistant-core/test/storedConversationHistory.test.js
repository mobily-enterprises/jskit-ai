import assert from "node:assert/strict";
import test from "node:test";
import { conversationNativeMessages, createConversationChangeover, storedConversationHistory } from "../src/server/conversation/index.js";

const NOTES = [{ attachmentId: "file-1", name: "notes.txt" }];

// A saved conversation of two turns at revision 6. Its turns name their engine only in metadata.assistantSelection, as
// a host's own turns do. The second turn's user message is still waiting for its receipt; its assistant replies are a
// native continuation (they repeat one identity); and replaceAssistant dropped an earlier reply of it at revision 5.
function savedTurns() {
  return [
    { turnId: "000001", metadata: { assistantSelection: { engineId: "codex" }, nativeMessageVersions: { "000001/assistant/": "native-a1" } },
      messages: [
        { role: "user", messageId: "u1", text: "Plan the release.", data: { page: "releases" }, transcriptRevision: { added: 1, changed: 1 } },
        { role: "assistant", messageId: "a1", text: "Here is the plan.", attachments: NOTES, transcriptRevision: { added: 2, changed: 2 } }
      ] },
    { turnId: "000002", metadata: { assistantSelection: { engineId: "codex" } },
      messages: [
        { role: "user", messageId: "u2", text: "Add the changelog.", data: { page: "changelog" }, receipt: false,
          transcriptRevision: { added: 3, changed: 3 } },
        { role: "assistant", messageId: "a2", text: "Adding it.", transcriptRevision: { added: 5, changed: 5 },
          transcriptRemovals: [{ role: "assistant", messageId: "a-dropped", added: 4, removed: 5 }] },
        { role: "assistant", messageId: "a3", text: "Added it.", transcriptRevision: { added: 6, changed: 6 } }
      ] }
  ];
}

// The storage's read transaction over savedTurns(), with the change reads a storage that keeps revisions offers.
function readSaved(operation) {
  const turns = savedTurns();
  const touched = (turn, after) => turn.messages.some(message => message.transcriptRevision.changed > after ||
    (message.transcriptRemovals || []).some(removal => removal.removed > after));
  return operation({
    async readChangesAfter(after) { return { revision: 6, turns: turns.filter(turn => touched(turn, after)) }; },
    async readRevision() { return 6; },
    async listTurnIds() { return turns.map(turn => turn.turnId); },
    async readTurn(turnId) { return turns.find(turn => turn.turnId === turnId) || null; },
    async findMessageTurnId(messageId) {
      return turns.find(turn => turn.messages.some(message => message.messageId === messageId))?.turnId || null;
    }
  });
}

const hostEngine = turn => turn.metadata?.assistantSelection?.engineId;

test("the stored history reader's defaults give today's ids, versions and fields", async () => {
  const history = storedConversationHistory(readSaved);
  const { sequence, messages, removed } = await history.readChangesAfter(-1);
  assert.equal(sequence, 6);
  assert.deepEqual(messages, [
    { id: "000001/user/", role: "user", messageId: "u1", text: "Plan the release.", data: { page: "releases" },
      engineId: undefined, originalVersion: undefined, addedSequence: 1,
      version: "c0670b2221d4491b562ea00905141c21d52f130f25d1ab148617a1f48d6afe7b" },
    { id: "000001/assistant/", role: "assistant", messageId: "a1", text: "Here is the plan.", attachments: NOTES,
      engineId: undefined, originalVersion: "native-a1", addedSequence: 2,
      version: "5aa5abaa898884b6a79b850e0539b9a9959471f2797607d68d24754a6aa4e2a1" },
    { id: "000002/user/", role: "user", messageId: "u2", text: "Add the changelog.", data: { page: "changelog" },
      engineId: undefined, originalVersion: undefined, addedSequence: 3,
      version: "c81e13c87a65b723238c9fef50c2304cd62f96ac4fdeb21eccc2d76b3269b222" },
    { id: "000002/assistant/", role: "assistant", messageId: "a2", text: "Adding it.", engineId: undefined, addedSequence: 5,
      version: "b0447ebeb6b6c2f3d310f0d2ac290b842e1b9e7af861779bb7c6e6d062610fd7" },
    { id: "000002/assistant/a3", role: "assistant", messageId: "a3", text: "Added it.", engineId: undefined, addedSequence: 6,
      version: "15430dfcd7976f81fde272abadadfee4114e1dca0cfc4358283f59b9490f5de1" }
  ]);
  assert.deepEqual(removed, [{ addedSequence: 4, id: "000002/assistant/a-dropped" }]);
  // The list form keeps each message's written identity and its revision stamps, as today.
  assert.deepEqual(conversationNativeMessages(savedTurns()).map(({ id, version, changedSequence }) => [id, version, changedSequence]), [
    ["000001/user/", "c0670b2221d4491b562ea00905141c21d52f130f25d1ab148617a1f48d6afe7b", 1],
    ["000001/assistant/", "5aa5abaa898884b6a79b850e0539b9a9959471f2797607d68d24754a6aa4e2a1", 2],
    ["000002/user/", "c81e13c87a65b723238c9fef50c2304cd62f96ac4fdeb21eccc2d76b3269b222", 3],
    ["000002/assistant/", "b0447ebeb6b6c2f3d310f0d2ac290b842e1b9e7af861779bb7c6e6d062610fd7", 5],
    ["000002/assistant/", "15430dfcd7976f81fde272abadadfee4114e1dca0cfc4358283f59b9490f5de1", 6]
  ]);
});

test("by default a message's engine is the one its turn's metadata.runtime names, and a host's engineOf overrides it", async () => {
  const turn = { turnId: "000001", metadata: { runtime: { engine: "claude" }, assistantSelection: { engineId: "codex" } },
    messages: [{ role: "assistant", messageId: "a1", text: "Done." }] };
  assert.deepEqual(conversationNativeMessages([turn]).map(message => message.engineId), ["claude"]);
  assert.deepEqual(conversationNativeMessages([turn], { engineOf: hostEngine }).map(message => message.engineId), ["codex"]);
  const read = operation => operation({ async findMessageTurnId() { return "000001"; }, async readTurn() { return turn; } });
  assert.equal((await storedConversationHistory(read).readMessage("a1")).engineId, "claude");
  assert.equal((await storedConversationHistory(read, undefined, { engineOf: hostEngine }).readMessage("a1")).engineId, "codex");
});

test("a seen map saved by a host's own reader causes no catch-up through the reader with its engine and without data", async () => {
  // A host's own reader saved this binding: its versions hash each message's role, text and attachments without
  // `data`, and it names a turn's engine from metadata.assistantSelection. These versions were computed by that
  // reader for savedTurns(). The engine has seen the conversation through revision 2 and the second turn's first two
  // messages since; its own later reply (a3) was not remembered yet.
  const hostSaved = () => ({ lastEngine: "codex", engines: { codex: { seenThrough: 2, seen: {
    "000002/user/": "1f5e34dc5bf3fb80de3b61195adc9b51a2dfb8c1dce89c591bc6271e4ded73a2",
    "000002/assistant/": "b0447ebeb6b6c2f3d310f0d2ac290b842e1b9e7af861779bb7c6e6d062610fd7"
  } } } });
  async function sendThrough(history) {
    let saved = hostSaved();
    const prompts = [];
    const changeover = createConversationChangeover({
      state: { read: async () => structuredClone(saved), write: async value => { saved = structuredClone(value); } },
      transcript: { hasMessage: async () => false, writeUserMessage: async () => {} },
      agent: { async sendMessage(input) { prompts.push(input.message); return { delivered: true }; } }
    });
    await changeover.send({ engineId: "codex", history, input: { messageId: "u3", message: "Publish it." } });
    return { prompts, saved };
  }

  const { prompts, saved } = await sendThrough(storedConversationHistory(readSaved, undefined, { engineOf: hostEngine, data: false }));
  assert.deepEqual(prompts, ["Publish it."]);
  assert.deepEqual(saved.engines.codex, { seen: {}, seenThrough: 6 });
  const { messages } = await storedConversationHistory(readSaved, undefined, { engineOf: hostEngine, data: false }).readChangesAfter(2);
  assert.deepEqual(messages.map(({ id, engineId, data, version }) => [id, engineId, data, version]), [
    ["000002/user/", "codex", undefined, "1f5e34dc5bf3fb80de3b61195adc9b51a2dfb8c1dce89c591bc6271e4ded73a2"],
    ["000002/assistant/", "codex", undefined, "b0447ebeb6b6c2f3d310f0d2ac290b842e1b9e7af861779bb7c6e6d062610fd7"],
    ["000002/assistant/a3", "codex", undefined, "15430dfcd7976f81fde272abadadfee4114e1dca0cfc4358283f59b9490f5de1"]
  ]);
  assert.equal(messages.some(message => Object.hasOwn(message, "data")), false, "Without data, no message carries it.");

  // Read with the defaults, the same binding sees a changed user message and an unknown reply: a catch-up.
  const defaults = await sendThrough(storedConversationHistory(readSaved));
  assert.notEqual(defaults.prompts[0], "Publish it.");
  assert.match(defaults.prompts[0], /"id":"000002\/user\/"/);
  assert.match(defaults.prompts[0], /"id":"000002\/assistant\/a3"/);
});

test("the stored history reader with receipts keeps the mark of a message still waiting for its receipt", async () => {
  const withReceipts = storedConversationHistory(readSaved, undefined, { receipts: true });
  assert.equal((await withReceipts.readMessage("u2")).receipt, false);
  assert.deepEqual((await withReceipts.readChangesAfter(-1)).messages.filter(message => Object.hasOwn(message, "receipt"))
    .map(message => message.messageId), ["u2"]);
  assert.equal(Object.hasOwn(await storedConversationHistory(readSaved).readMessage("u2"), "receipt"), false);
  assert.equal(conversationNativeMessages(savedTurns(), { receipts: true })[2].receipt, false);

  // Sent again, the message the reader marks is checked with the engine, never declared delivered from the transcript.
  const asked = [];
  const changeover = createConversationChangeover({
    state: { read: async () => ({ lastEngine: "codex", engines: { codex: { seen: {}, seenThrough: 6 } } }), write: async () => {} },
    transcript: { hasMessage: async () => true, writeUserMessage: async () => {} },
    agent: { async inspectMessageAdmission({ messageId }) { asked.push(messageId); return { admission: "accepted" }; } }
  });
  assert.deepEqual(await changeover.send({ engineId: "codex", history: withReceipts, input: { messageId: "u2", message: "Add the changelog." } }),
    { ok: true, delivered: true, messageId: "u2", duplicate: true });
  assert.deepEqual(asked, ["u2"]);
});
