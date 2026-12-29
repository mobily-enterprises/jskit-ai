import assert from "node:assert/strict";
import test from "node:test";
import { createConversationChangeover, createConversationRuntime, createMemoryConversationStorage,
  upgradeConversationRuntimeState } from "../src/server/conversation/index.js";
import { createReentrantConversationStorage } from "../src/server/conversation/storage.js";
import { createConversationTranscript } from "../src/server/conversation/transcript.js";
import { createConversationReads } from "../src/server/conversation/conversationReads.js";
import { createConversationDelivery } from "../src/server/conversation/conversationDelivery.js";
import { createConversationReplacement } from "../src/server/conversation/conversationReplacement.js";
import { createAiConnectionResolver } from "../../connectors-catalog/src/server/ai.js";

// A runtime-owned conversation keeps its continuity in its version 4 record's `changeover`, the record a host stores.
// Each test drives the runtime's own delivery and replacement over its own memory storage; the native engine is a
// double that records the prompt it is given and answers as a native owner does.

const at = "2026-01-01T00:00:00.000Z";
const context = { actor: { id: "owner" } };
const configuration = { systemPrompt: "Keep the agreed colour." };

// The native history the engine reads: a user's message and the Codex reply to it.
const history = [
  { id: "000001/user/", messageId: "m-1", role: "user", text: "Pick a colour.", attachments: [], version: "v-user" },
  { id: "000001/assistant/", messageId: "000001:assistant", role: "assistant", text: "Blue.", attachments: [], version: "v-reply", engineId: "codex" }
];
const seenHistory = { "000001/user/": "v-user", "000001/assistant/": "v-reply" };

function fixture(runtime) {
  const storage = createReentrantConversationStorage(createMemoryConversationStorage());
  const transcript = createConversationTranscript({ storage, applicationTurns: true });
  const reads = createConversationReads({ storage, transcript, streams: {}, turnLeases: { runningElsewhere: async () => null },
    attachmentsOffered: false, completedEnvelope: false });
  const events = { async access() {}, async emit() {}, async setPhase() {} };
  const entries = {
    readState: async entry => (await storage.read(entry.id, transaction => transaction.readMetadata())).runtime,
    openProvider: async () => ({ async dispose() {} }),
    adoptBinding: (entry, { engine, segmentId }) => Object.assign(entry, { engine, segmentId })
  };
  const delivery = createConversationDelivery({ storage, transcript, events, entries, reads, limits: {}, persistCommentary: true,
    completedEnvelope: false, maximumFinalReply: 10_000, maximumCompletedOutput: 10_000 });
  const bindings = { codex: () => ({ threadId: "" }), opencode: () => ({ sessionId: "", databasePath: "/native/new.db" }) };
  const providers = { createDriver: engine => ({ validateConfiguration() {}, createBinding: async () => bindings[engine]() }) };
  const replacement = createConversationReplacement({ storage, providers, events, entries, reads, delivery, completedEnvelope: false,
    defaultIntegrationId: undefined, maximumContinuity: 100_000 });
  const metadata = () => storage.read("chat", transaction => transaction.readMetadata());
  return storage.write("chat", transaction => transaction.writeMetadata({ runtime })).then(() => ({ storage, delivery, replacement, metadata,
    entry: (patch = {}) => ({ id: "chat", engine: runtime.engine, segmentId: runtime.segmentId, active: null, host: {},
      driver: { canonicalTranscript: false }, provider: { async dispose() {} }, ...patch }) }));
}

// The native engine's double: records each prompt, acknowledges it on `threadId`, and confirms its delivery.
function nativeEngine(threadId) {
  const prompts = [];
  return { prompts, async sendMessage(input) {
    prompts.push(input.message);
    await input.onPromptSending({ threadId });
    return { ok: true, delivered: true, messageId: input.messageId, threadId };
  } };
}

const sendInput = (messageId, text) => ({ messageId, message: text, displayMessage: text, displayAttachments: [], attachmentIds: [] });
const authoredRequest = (messageId, text) => ({ input: { messageId, text, attachments: [], origin: "user" }, at });

const codexRecord = (changeover, patch = {}) => ({ version: 4, engine: "codex", segmentId: "segment-1", configuration,
  binding: { threadId: "t-1" }, predecessors: [], changeover, ...patch });

test("a version 3 record is refused at open, naming the offline upgrade, and opens once upgraded", async () => {
  const connections = createAiConnectionResolver({ authorize: actor => actor, configuration: { schemaVersion: 1, registrations: {}, integrations: {
    assistant: { provider: "ai", accountMode: "shared", scopes: [], authentication: { method: "none" }, settings: { model: "opencode/mimo-v2.5-free" } }
  } } });
  const storage = createMemoryConversationStorage();
  const saved = { runtime: { version: 3, engine: "api", lastEngine: "api", segmentId: "segment-1", predecessors: [], seen: {},
    configuration: { ...configuration, integrationId: "assistant" } } };
  await storage.write("chat", transaction => transaction.writeMetadata(saved));
  const runtime = createConversationRuntime({ authorize: () => true, storage, connections });
  try {
    await assert.rejects(runtime.open({ id: "chat", context: {} }), { status: 409, code: "conversation_storage_version",
      message: /offline runtime-state upgrade \(upgradeConversationRuntimeState\) to version 4/u });
    assert.deepEqual(await storage.read("chat", transaction => transaction.readMetadata()), saved, "The refused record is not changed");

    const { metadata } = upgradeConversationRuntimeState({ metadata: saved, conversationLog: [] });
    await storage.write("chat", transaction => transaction.writeMetadata(metadata));
    const conversation = await runtime.open({ id: "chat", context: {} });
    assert.equal((await conversation.read()).segmentId, "segment-1");
    const opened = (await storage.read("chat", transaction => transaction.readMetadata())).runtime;
    assert.equal(opened.version, 4);
    assert.equal(opened.changeover.lastEngine, "api");
  } finally {
    await runtime.close();
  }
});

test("a version 4 write keeps a change to another engine's changeover entry", async () => {
  const claudePending = { messageId: "m-c", message: "Hello Claude.", displayMessage: "Hello Claude.", displayAttachments: [],
    attachmentIds: [], seen: {}, attempted: true, threadId: "c-1" };
  const f = await fixture(codexRecord({ lastEngine: "claude", engines: { codex: { seen: {} },
    claude: { seen: { "000001/user/": "v-user" }, pending: claudePending } } }));
  const changeover = createConversationChangeover({ state: f.delivery.changeoverState(f.entry()) });
  // Claude delivered last, so its own late reply is remembered on its entry, not the current engine's.
  const late = { id: "000002/assistant/", messageId: "000002:assistant", role: "assistant", text: "Late.", attachments: [],
    version: "v-late", engineId: "claude" };
  await changeover.remember({ engineId: "codex", messages: [...history, late] });
  assert.deepEqual((await f.metadata()).runtime.changeover.engines.claude,
    { seen: { "000001/user/": "v-user", "000002/assistant/": "v-late" }, pending: claudePending });

  // Cancelling Claude's attempt drops it from Claude's entry, and nothing else.
  assert.equal(await changeover.discard({ messageId: "m-c" }), true);
  const saved = (await f.metadata()).runtime;
  assert.deepEqual(saved.changeover, { lastEngine: "claude", engines: { codex: { seen: {} },
    claude: { seen: { "000001/user/": "v-user", "000002/assistant/": "v-late" } } } });
  assert.equal(Object.hasOwn(saved, "seen"), false, "Version 4 keeps no history cursor outside its changeover record");
  assert.equal(Object.hasOwn(saved, "lastEngine"), false);
});

test("a native replacement is saved preparing, then ready, then accepted with its retired conversation", async () => {
  const f = await fixture(codexRecord({ lastEngine: "codex", engines: { codex: { seen: seenHistory } } }));
  const entry = f.entry();
  let preparing;
  entry.provider = { async dispose() { preparing = (await f.metadata()).runtime; } };
  const operation = { operationId: "renew-1", expectedSegmentId: "segment-1", reason: "renewal", briefing: "The colour is blue." };
  const { segmentId } = await f.replacement.replace(entry, context, operation, false, "canonical");

  assert.equal(preparing.changeover.replacement.status, "preparing", "The prepared replacement is saved before the native conversation closes");
  assert.equal(preparing.changeover.replacement.handover, "The colour is blue.");
  assert.equal(Object.hasOwn(preparing.replacement, "preparedAt"), false, "The replacement's allocation keeps no second preparation time");
  const ready = (await f.metadata()).runtime;
  assert.equal(ready.segmentId, segmentId);
  assert.equal(ready.replacement, undefined);
  assert.deepEqual(ready.changeover, { lastEngine: "", engines: { codex: { seen: {} } }, replacement: { operationId: "renew-1",
    engineId: "codex", status: "ready", handover: "The colour is blue.", bindingNames: ["binding"],
    previous: { engineId: "codex", conversationId: "t-1" }, preparedAt: preparing.changeover.replacement.preparedAt } });
  assert.equal(ready.predecessors.at(-1).preparedAt, preparing.changeover.replacement.preparedAt);
  assert.deepEqual(ready.predecessors.at(-1).seen, seenHistory, "The predecessor keeps its engine's cursor as its restore snapshot");

  const engine = nativeEngine("t-2");
  const successor = f.entry({ segmentId });
  const delivered = await f.delivery.nativeChangeover(successor, context, authoredRequest("m-2", "Continue."), engine.sendMessage)
    .send({ engineId: "codex", messages: history, input: sendInput("m-2", "Continue.") });
  assert.equal(delivered.delivered, true);
  assert.match(engine.prompts[0], /The colour is blue\./u, "The successor's first prompt carries the briefing");
  const accepted = (await f.metadata()).runtime;
  const { acceptedAt } = accepted.changeover.replacement;
  assert.equal(accepted.changeover.replacement.status, "accepted");
  assert.deepEqual(accepted.changeover.retiredConversations, [{ engineId: "codex", conversationId: "t-1", operationId: "renew-1",
    successorConversationId: "t-2", acceptedAt }]);
  assert.equal(accepted.changeover.lastEngine, "codex");
  assert.equal(accepted.changeover.engines.codex.pending, undefined);
  assert.equal(accepted.predecessors.at(-1).acceptedAt, acceptedAt);
  assert.equal(accepted.request, undefined);
});

test("an OpenCode binding restores across two integrations from its own retained snapshot", async () => {
  const opencode = integrationId => ({ ...configuration, integrationId });
  const original = { segmentId: "oc-a", engine: "opencode", configuration: opencode("a"), binding: { sessionId: "s-a", databasePath: "/native/a.db" },
    seen: { "000001/user/": "v-a" }, successorId: "oc-b", replacement: { operationId: "to-b", operation: "select" } };
  const second = { segmentId: "oc-b", engine: "opencode", configuration: opencode("b"), binding: { sessionId: "s-b", databasePath: "/native/b.db" },
    seen: { "000001/user/": "v-b" }, seenThrough: 7, successorId: "segment-1", replacement: { operationId: "to-codex", operation: "select" } };
  // The OpenCode entry is integration B's, which remembered a reply after it was retained; Codex is current.
  const f = await fixture(codexRecord({ lastEngine: "codex", engines: { codex: { seen: seenHistory },
    opencode: { seen: { "000001/user/": "v-b", "000002/assistant/": "v-late" }, seenThrough: 7 } } }, { predecessors: [original, second] }));
  const entry = f.entry();
  const select = async (operationId, engine, selected) => {
    await f.replacement.replace(entry, context, { operationId, expectedSegmentId: entry.segmentId, engine, configuration: selected }, true, "canonical");
    return (await f.metadata()).runtime;
  };

  const first = await select("back-to-a", "opencode", opencode("a"));
  assert.equal(first.segmentId, "oc-a");
  assert.deepEqual(first.binding, original.binding);
  assert.deepEqual(first.changeover.engines.opencode, { seen: { "000001/user/": "v-a" } }, "Integration A restores its own snapshot, not B's entry");
  assert.deepEqual(first.changeover.engines.codex, { seen: seenHistory });
  assert.deepEqual(first.predecessors.at(-1).seen, seenHistory);

  const codex = await select("back-to-codex", "codex", configuration);
  assert.equal(codex.segmentId, "segment-1");
  assert.deepEqual(codex.changeover.engines.codex, { seen: seenHistory }, "Codex restores its own changeover entry");
  assert.deepEqual(codex.predecessors.at(-1).seen, { "000001/user/": "v-a" });

  const restored = await select("back-to-b", "opencode", opencode("b"));
  assert.equal(restored.segmentId, "oc-b");
  assert.deepEqual(restored.binding, second.binding);
  assert.deepEqual(restored.changeover.engines.opencode, { seen: { "000001/user/": "v-b" }, seenThrough: 7 },
    "Integration B restores its own snapshot once A has used the OpenCode entry");
});

test("a renewed segment's briefing waits only while that segment is current, and again when a selection returns to it", async () => {
  // An unstarted Codex handle: its renewal prepares no native conversation, so its successor delivers the briefing.
  const f = await fixture(codexRecord({ lastEngine: "codex", engines: { codex: { seen: seenHistory } } }, { binding: { threadId: "" } }));
  const entry = f.entry();
  const change = async (operation, selection) => {
    await f.replacement.replace(entry, context, { expectedSegmentId: entry.segmentId, ...operation }, selection, "canonical");
    return (await f.metadata()).runtime;
  };
  const renewed = await change({ operationId: "renew-1", reason: "renewal", briefing: "The colour is blue." }, false);
  const ready = { engineId: "codex", status: "ready", operationId: "renew-1", handover: "The colour is blue.",
    previous: { engineId: "codex", conversationId: "" } };
  assert.deepEqual(renewed.changeover.replacement, ready);

  const elsewhere = await change({ operationId: "to-opencode", engine: "opencode", configuration: { ...configuration, integrationId: "a" } }, true);
  assert.equal(elsewhere.changeover.replacement, undefined, "Another engine's segment has no briefing waiting for it");

  const returned = await change({ operationId: "back-to-codex", engine: "codex", configuration }, true);
  assert.equal(returned.segmentId, renewed.segmentId);
  assert.deepEqual(returned.changeover.replacement, ready, "Returning to the renewed segment waits for its briefing again");
});

test("a renewed segment's briefing is delivered once, however often a selection returns to it", async () => {
  // Renewal, a selection away and back, the briefing's delivery, then another selection away and back.
  const f = await fixture(codexRecord({ lastEngine: "codex", engines: { codex: { seen: seenHistory } } }, { binding: { threadId: "" } }));
  const entry = f.entry();
  const change = async (operation, selection) => {
    await f.replacement.replace(entry, context, { expectedSegmentId: entry.segmentId, ...operation }, selection, "canonical");
    return (await f.metadata()).runtime;
  };
  const away = { engine: "opencode", configuration: { ...configuration, integrationId: "a" } };
  const back = { engine: "codex", configuration };
  const prompts = [];
  const deliver = async (messageId, threadId) => {
    const engine = nativeEngine(threadId);
    const delivered = await f.delivery.nativeChangeover(entry, context, authoredRequest(messageId, "Continue."), engine.sendMessage)
      .send({ engineId: "codex", messages: history, input: sendInput(messageId, "Continue.") });
    assert.equal(delivered.delivered, true);
    prompts.push(...engine.prompts);
  };
  const renewed = await change({ operationId: "renew-1", reason: "renewal", briefing: "The colour is blue." }, false);
  await change({ operationId: "away-1", ...away }, true);
  assert.equal((await change({ operationId: "back-1", ...back }, true)).changeover.replacement.status, "ready");
  await deliver("m-2", "t-2");
  await change({ operationId: "away-2", ...away }, true);
  const returned = await change({ operationId: "back-2", ...back }, true);
  assert.equal(returned.segmentId, renewed.segmentId);
  await deliver("m-3", "t-3");

  assert.equal(prompts.length, 2);
  assert.equal(prompts.filter(prompt => prompt.includes("The colour is blue.")).length, 1, "The briefing is delivered exactly once");
  const saved = (await f.metadata()).runtime;
  assert.equal(saved.changeover.replacement.status, "accepted");
  assert.deepEqual(saved.changeover.retiredConversations, [{ engineId: "codex", conversationId: "", operationId: "renew-1",
    successorConversationId: "t-2", acceptedAt: saved.changeover.replacement.acceptedAt }]);
  assert.deepEqual(saved.predecessors.filter(segment => segment.acceptedAt).map(segment => segment.replacement.operationId), ["renew-1"],
    "The renewal's own predecessor is the one accepted");
});

test("an inspection-only request its engine did not admit stays inspection-only and attempted, and is never sent", async () => {
  const request = { messageId: "m-2", text: "Old", attachments: [], at, origin: "user" };
  const { metadata } = upgradeConversationRuntimeState({ metadata: { runtime: { version: 2, engine: "codex", segmentId: "segment-1",
    configuration, binding: { threadId: "t-1" }, seen: seenHistory, predecessors: [], request } }, conversationLog: [] });
  const pending = metadata.runtime.changeover.engines.codex.pending;
  assert.equal(pending.inspectionOnly, true);
  const f = await fixture(metadata.runtime);
  const answers = [{ notAdmitted: true }, { accepted: false }];
  const inspected = [];
  const entry = f.entry({ provider: { async inspectAdmission(input) {
    inspected.push(input.messageId);
    return answers.shift();
  } } });
  const engine = nativeEngine("t-1");
  const send = inspectOnly => f.delivery.nativeChangeover(entry, context, inspectOnly ? null : authoredRequest("m-2", "Old"), engine.sendMessage)
    .send({ engineId: "codex", messages: history, input: sendInput("m-2", "Old"), inspectOnly });

  assert.equal((await send(true)).notSent, true);
  assert.deepEqual((await f.metadata()).runtime.changeover.engines.codex.pending, pending,
    "The not-admitted receipt leaves the saved inspection-only attempt as it was");
  const retried = await send(false);
  assert.equal(retried.delivered, false);
  assert.equal(retried.code, "conversation_delivery_uncertain");
  assert.deepEqual(engine.prompts, [], "Its missing prompt is not sent");
  assert.deepEqual(inspected, ["m-2", "m-2"], "Each retry inspects its native receipt again");
});

test("a conversation sends the same prompt before and after its upgrade, with nothing delivered again", async () => {
  const v3 = { version: 3, engine: "codex", segmentId: "segment-1", configuration, binding: { threadId: "t-1" }, predecessors: [],
    lastEngine: "codex", seen: seenHistory };
  // Before: the changeover record the version 3 record stood for, as its reader gave it.
  const before = nativeEngine("t-1");
  let projected = { lastEngine: "codex", engines: { codex: { seen: structuredClone(seenHistory) } } };
  await createConversationChangeover({ state: { read: async () => structuredClone(projected), write: async value => { projected = value; } },
    transcript: { hasMessage: async () => false, async writeUserMessage() {} }, captureContext: true, applicationMessages: true,
    agent: { sendMessage: before.sendMessage } }).send({ engineId: "codex", messages: history, input: sendInput("m-2", "And now?") });

  const { metadata } = upgradeConversationRuntimeState({ metadata: { runtime: v3 }, conversationLog: [] });
  const f = await fixture(metadata.runtime);
  const after = nativeEngine("t-1");
  await f.delivery.nativeChangeover(f.entry(), context, authoredRequest("m-2", "And now?"), after.sendMessage)
    .send({ engineId: "codex", messages: history, input: sendInput("m-2", "And now?") });
  assert.deepEqual(after.prompts, before.prompts);
  assert.deepEqual(after.prompts, ["And now?"], "The engine already saw the history, so no catch-up is sent");
  assert.deepEqual((await f.metadata()).runtime.changeover, projected);
});

test("an upgraded mid-delivery prompt is inspected on retry and never sent again", async () => {
  const pending = { messageId: "m-7", text: "Hi", attachments: [], at, origin: "user", message: "Hi", displayMessage: "Hi",
    displayAttachments: [], attachmentIds: [], seen: seenHistory, attempted: true, threadId: "t-1" };
  const v3 = { version: 3, engine: "codex", segmentId: "segment-1", configuration, binding: { threadId: "t-1" }, predecessors: [],
    lastEngine: "codex", seen: seenHistory, request: pending };
  const { metadata } = upgradeConversationRuntimeState({ metadata: { runtime: v3 }, conversationLog: [] });
  const f = await fixture(metadata.runtime);
  const inspected = [];
  const entry = f.entry({ provider: { async inspectAdmission(input) {
    inspected.push({ messageId: input.messageId, threadId: input.threadId, message: input.message });
    return { accepted: true, status: "completed", messages: [{ id: "reply", role: "assistant", text: "Hello." }] };
  } } });
  const engine = nativeEngine("t-1");
  const delivered = await f.delivery.nativeChangeover(entry, context, authoredRequest("m-7", "Hi"), engine.sendMessage)
    .send({ engineId: "codex", messages: history, input: sendInput("m-7", "Hi") });
  assert.equal(delivered.delivered, true);
  assert.deepEqual(engine.prompts, [], "The attempted prompt is not sent again");
  assert.deepEqual(inspected, [{ messageId: "m-7", threadId: "t-1", message: "Hi" }], "Its native receipt is inspected instead");
  const saved = (await f.metadata()).runtime;
  assert.equal(saved.request, undefined);
  assert.equal(saved.changeover.engines.codex.pending, undefined);
  const turn = await f.storage.read("chat", async transaction => transaction.readTurn((await transaction.listTurnIds())[0]));
  assert.equal(turn.user.messageId, "m-7");
  assert.equal(turn.assistant.text, "Hello.");
});
