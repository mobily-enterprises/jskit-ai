import assert from "node:assert/strict";
import test from "node:test";
import {
  changeoverBriefingPending, changeoverCaughtUp, changeoverPending, changeoverPendingMessages, changeoverReplacement,
  changeoverRetiredConversations, createConversationRuntime, createMemoryConversationStorage, upgradeConversationRuntimeState
} from "../src/server/conversation/index.js";
import { createConversationEntries } from "../src/server/conversation/conversationEntries.js";
import { createAiConnectionResolver } from "../../connectors-catalog/src/server/ai.js";

// A host's own logical conversation: its original commands, read and stream.
const logicalConversation = (overrides = {}) => ({
  sessionId: "session", namespace: "logical", engine: "claude",
  read: async () => ({ engine: "claude", conversationLog: [], status: "ready" }),
  readStream: async () => ({ messages: [] }),
  commands: { send: async () => ({ status: "accepted" }), cancel: async () => ({ ok: true }),
    select: async () => ({ ok: true }), inspectDelivery: async () => ({ status: "unknown" }) },
  ...overrides
});

// A scoped Codex conversation: its native identity and the run owner's existing operations.
const scopedConversation = (overrides = {}) => ({
  sessionId: "session", namespace: "scoped", engine: "codex",
  native: { scoped: { conversationId: "chat" }, preparation: { cleanup: () => ({}) },
    runOwner: { startConversationTurn: async () => ({}), readConversation: async () => ({ status: "ready" }),
      waitForConversationTurn: async () => ({ status: "ready" }), stopConversation: async () => ({ ok: true }),
      deleteConversation: async () => ({ ok: true }), closeSession: async () => ({ ok: true, closed: true }) } },
  ...overrides
});

async function withRuntime(options, operation) {
  const runtime = createConversationRuntime({ authorize: () => true, ...options });
  try {
    return await operation(runtime);
  } finally {
    await runtime.close();
  }
}

const opening = (conversation, request = {}, runtimeOptions = {}) =>
  withRuntime({ host: { conversation: () => conversation }, ...runtimeOptions }, runtime => runtime.open({ id: "session", context: {}, ...request }));

test("opening refuses a host conversation that lacks what its kind needs", async () => {
  const logical = "A logical conversation requires its complete original command, read and stream owners.";
  const scoped = "An original scoped conversation requires its native representation, identity and existing operations.";
  const bound = "A bound native conversation requires its original identity, store, preparation and native owners.";
  const { send: _send, ...withoutSend } = logicalConversation().commands;
  const { readStream: _readStream, ...withoutStream } = logicalConversation();
  const { deleteConversation: _delete, ...withoutDelete } = scopedConversation().native.runOwner;
  for (const [label, conversation, request, message] of [
    ["logical without send", logicalConversation({ commands: withoutSend }), {}, logical],
    ["logical without readStream", withoutStream, {}, logical],
    ["logical with settings", logicalConversation(), { configuration: { model: "one" } }, logical],
    ["logical read natively", logicalConversation(), { representation: "native" }, logical],
    ["scoped read canonically", scopedConversation(), {}, scoped],
    ["scoped without identity", scopedConversation({ native: { ...scopedConversation().native, scoped: { conversationId: "" } } }),
      { representation: "native" }, scoped],
    ["scoped API conversation", scopedConversation({ engine: "api" }), { representation: "native" }, scoped],
    ["scoped without deletion", scopedConversation({ native: { ...scopedConversation().native, runOwner: withoutDelete } }),
      { representation: "native" }, scoped],
    ["another session's", logicalConversation({ sessionId: "other" }), {}, bound],
    ["blank namespace", logicalConversation({ namespace: "" }), {}, bound],
    ["unknown engine", logicalConversation({ engine: "api" }), {}, bound],
    ["bound Codex without owners", { sessionId: "session", namespace: "bound", engine: "codex", native: { runOwner: {} },
      prepareInput: async () => ({}), read: async () => ({}) }, {}, bound],
    ["bound Codex without prepareInput", { sessionId: "session", namespace: "bound", engine: "codex",
      native: { runOwner: {}, providerOwner: {} }, read: async () => ({}) }, {}, bound],
    ["history budget as a number", logicalConversation({ maximumHistoryBytes: 4096 }), {},
      "A bound native history budget requires a server-owned resolver."]
  ]) {
    await assert.rejects(opening(conversation, request), { name: "TypeError", message }, label);
  }
  // A host that prepares no conversation for this id leaves it to the runtime, which reads it canonically.
  for (const representation of ["native", "summary"]) {
    await assert.rejects(opening(null, { representation }),
      { name: "TypeError", message: "Native result representation requires an original bound conversation." }, representation);
  }
  await assert.rejects(opening(logicalConversation(), {}, { persistCommentary: false }), { name: "TypeError",
    message: "Transient commentary requires a runtime-owned transcript; supplied conversations retain their host's policy." });
});

test("a logical conversation's handle keeps its original read, selection and subscription operations", async () => {
  await withRuntime({ host: { conversation: () => logicalConversation() } }, async runtime => {
    const handle = await runtime.open({ id: "session", context: {} });
    await assert.rejects(handle.wait(), { status: 400, code: "conversation_original_read_only",
      messageCode: "assistant.conversation.originalReadOnly", message: "This conversation uses its original read and subscription operations." });
    await assert.rejects(handle.configure({ model: "two" }), { status: 400, code: "conversation_authorized_selection_required",
      messageCode: "assistant.conversation.authorizedSelectionRequired", message: "Use the conversation's authorized selection operation." });
    await assert.rejects(handle.subscribe(), { name: "TypeError", message: "A conversation listener is required." });
    await assert.rejects(handle.subscribe("listener"), { name: "TypeError", message: "A conversation listener is required." });
    await assert.rejects(handle.cancel(undefined, { timeLimit: "yes" }), { name: "TypeError", message: "A stop's timeLimit must be true or false." });
    await assert.rejects(handle.cancel(undefined, { stop: { message: "Stopped by Kim Ito.", stopped: { by: "person" } } }),
      { name: "TypeError", message: "A stop must be one conversationStop() made." });
    assert.equal(typeof await handle.subscribe(() => {}), "function", "A listener subscribes");
  });
});

test("a scoped conversation's handle keeps its original event delivery", async () => {
  await withRuntime({ host: { conversation: () => scopedConversation() } }, async runtime => {
    const handle = await runtime.open({ id: "session", context: {}, representation: "native" });
    await assert.rejects(handle.subscribe(() => {}), { status: 409, code: "conversation_event_delivery_retained",
      messageCode: "assistant.conversation.eventDeliveryRetained", message: "This scoped conversation retains its original event delivery." });
  });
});

test("opening refuses a storage adapter without the runtime's transaction operations", async () => {
  const storage = createMemoryConversationStorage();
  // An adapter whose transactions lack replaceAssistant, which the runtime storage contract requires.
  const partial = {
    read: (scope, operation) => storage.read(scope, operation),
    write: (scope, operation) => storage.write(scope, transaction => operation({ ...transaction, replaceAssistant: undefined }))
  };
  await withRuntime({ storage: partial }, async runtime => {
    await assert.rejects(runtime.open({ id: "chat", context: {} }), { name: "TypeError",
      message: "Conversation runtime storage requires transaction.replaceAssistant(). Run the runtime storage contract checks before using this adapter." });
  });
  assert.deepEqual(await storage.read("chat", transaction => transaction.readMetadata()), {}, "Nothing was saved");
});

// The API engine's connections: one shared integration, as an application configures it.
const connections = createAiConnectionResolver({ authorize: actor => actor, configuration: { schemaVersion: 1, registrations: {}, integrations: {
  assistant: { provider: "ai", accountMode: "shared", scopes: [], authentication: { method: "none" }, settings: { model: "opencode/mimo-v2.5-free" } }
} } });

test("opening refuses saved runtime state from before version 4, and an engine change outside replace()", async () => {
  const saved = { version: 4, engine: "api", segmentId: "segment-1", predecessors: [],
    changeover: { lastEngine: "api", engines: { api: { seen: {} } } }, configuration: { integrationId: "assistant" } };
  const upgrade = "This conversation needs its offline runtime-state upgrade (upgradeConversationRuntimeState) to version 4 before it can be opened. Its saved requests were not replayed or changed.";
  for (const [label, runtimeState] of [["version 3", { ...saved, version: 3 }], ["no changeover", { ...saved, changeover: undefined }],
    ["no lastEngine", { ...saved, changeover: { engines: saved.changeover.engines } }],
    ["blank segment", { ...saved, segmentId: "" }], ["no predecessors", { ...saved, predecessors: undefined }]]) {
    const storage = createMemoryConversationStorage();
    await storage.write("chat", transaction => transaction.writeMetadata({ runtime: runtimeState }));
    const before = await storage.read("chat", transaction => transaction.readMetadata());
    await withRuntime({ storage, connections }, async runtime => {
      await assert.rejects(runtime.open({ id: "chat", context: {} }), { status: 409, code: "conversation_storage_version", message: upgrade }, label);
    });
    assert.deepEqual(await storage.read("chat", transaction => transaction.readMetadata()), before, `${label}: the saved state is not changed`);
  }
  const storage = createMemoryConversationStorage();
  await storage.write("chat", transaction => transaction.writeMetadata({ runtime: saved }));
  const before = await storage.read("chat", transaction => transaction.readMetadata());
  await withRuntime({ storage, connections }, async runtime => {
    await assert.rejects(runtime.open({ id: "chat", context: {}, engine: "codex" }), { status: 409, code: "conversation_use_replace_for_engine",
      messageCode: "assistant.conversation.useReplaceForEngine", message: "Use replace() to change this conversation's engine." });
  });
  assert.deepEqual(await storage.read("chat", transaction => transaction.readMetadata()), before,
    "The engine change is refused before the open saves anything");
});

test("opening a host conversation refuses another engine and application tools it cannot bind", async () => {
  await assert.rejects(opening(logicalConversation(), { engine: "codex" }), { status: 409, code: "conversation_engine_changed",
    messageCode: "assistant.conversation.engineChanged", message: "The selected native engine changed." });
  const tools = "Bound application tools require a catalogue, an admitted conversation and a server-owned context mapper.";
  const actions = { listDefinitions: () => [], execute: async () => ({}) };
  for (const [label, conversation, runtimeOptions] of [
    ["no catalogue", logicalConversation({ applicationTools: { prepareContext: () => ({}) } }), {}],
    ["a logical conversation", logicalConversation({ applicationTools: { prepareContext: () => ({}) } }), { actions }],
    ["a scoped conversation", scopedConversation({ applicationTools: { prepareContext: () => ({}) } }), { actions }],
    ["no context mapper", logicalConversation({ applicationTools: {} }), { actions }]
  ]) {
    await assert.rejects(opening(conversation, conversation.native?.scoped ? { representation: "native" } : {}, runtimeOptions),
      { name: "TypeError", message: tools }, label);
  }
});

test("a host's logical or scoped conversation keeps its original replacement and send operations", async () => {
  const selected = [];
  const sent = [];
  const logical = logicalConversation({ commands: { ...logicalConversation().commands,
    async select(input) { selected.push(input); return { ok: true, selected: input.engine }; },
    async send(input) { sent.push(input.messageId); return { status: "accepted" }; } } });
  await withRuntime({ host: { conversation: () => logical } }, async runtime => {
    const handle = await runtime.open({ id: "session", context: {} });
    const operation = { operationId: "renew", expectedSegmentId: "segment", reason: "renewal", briefing: "Continue." };
    await assert.rejects(handle.replace(operation), { status: 400, code: "conversation_replacement_policy_retained",
      messageCode: "assistant.conversation.replacementPolicyRetained", message: "This conversation retains its original replacement policy." });
    assert.deepEqual(await handle.select({ operationId: "pick", engine: "codex" }), { ok: true, selected: "codex" }, "Selection is the host's own");
    assert.deepEqual(selected, [{ operationId: "pick", engine: "codex" }]);
    await assert.rejects(handle.wake({ messageId: "event-1", text: "An application event." }), { status: 400,
      code: "conversation_original_send_only", messageCode: "assistant.conversation.originalSendOnly",
      message: "This conversation supports its original application Send operation." });
    assert.deepEqual(await handle.send({ messageId: "typed-1", text: "Hello." }), { status: "accepted" });
    assert.deepEqual(sent, ["typed-1"], "Only the person's own message reaches the host's Send");
  });
  await withRuntime({ host: { conversation: () => scopedConversation() } }, async runtime => {
    const handle = await runtime.open({ id: "session", context: {}, representation: "native" });
    for (const operation of [handle.replace({ operationId: "renew", expectedSegmentId: "segment", reason: "renewal", briefing: "Continue." }),
      handle.select({ operationId: "pick", expectedSegmentId: "segment", engine: "claude" })]) {
      await assert.rejects(operation, { status: 409, code: "conversation_selected_profile_retained",
        messageCode: "assistant.conversation.selectedProfileRetained", message: "This scoped conversation retains its original selected profile." });
    }
  });
});

// Every changeover record accessor's answer, for each engine a conversation may use.
const changeoverAnswers = record => ({
  pending: Object.fromEntries(["codex", "claude"].map(engine => [engine, changeoverPending(record, engine)])),
  pendingMessages: changeoverPendingMessages(record),
  caughtUp: Object.fromEntries(["codex", "claude"].map(engine => [engine, changeoverCaughtUp(record, engine)])),
  replacement: changeoverReplacement(record),
  briefingPending: changeoverBriefingPending(record),
  retiredConversations: changeoverRetiredConversations(record)
});

test("a host-bound conversation's state exposes its host record as changeover, read as earlier releases stored it", async () => {
  const pending = { messageId: "m-7", message: "Continue.", displayMessage: "Continue.", displayAttachments: [], attachmentIds: [],
    seen: { "m-1": "v-1" }, attempted: true, threadId: "t-1" };
  const retired = { engineId: "codex", conversationId: "t-0", operationId: "op-0", successorConversationId: "t-1", acceptedAt: "2026-01-01T00:00:00.000Z" };
  // Shaped as earlier releases stored it: no seenThrough, a completed rewind and retired conversations.
  const legacy = { lastEngine: "codex", engines: { codex: { seen: { "m-1": "v-1" }, pending }, api: { seen: {} } },
    rewind: { completed: true }, retiredConversations: [retired] };
  const ready = { ...structuredClone(legacy), replacement: { operationId: "op-1", engineId: "codex", status: "ready",
    handover: "Earlier conversation.", previous: { engineId: "codex", conversationId: "t-0" } } };
  const entries = createConversationEntries({});
  for (const [label, delivery] of [["legacy", legacy], ["ready", ready], ["caught up elsewhere", { ...structuredClone(legacy), lastEngine: "claude" }]]) {
    const raw = structuredClone(delivery);
    const entry = { id: "session", engine: "codex", driver: {}, conversation: {
      read: async () => ({ threadId: "t-1", configuration: {}, delivery: structuredClone(delivery) }),
      transcript: { hasMessage: async () => false } } };
    const state = await entries.readState(entry);
    assert.deepEqual(state.changeover, raw, `${label}: the host record as its state facility read it`);
    assert.deepEqual(changeoverAnswers(state.changeover), changeoverAnswers(raw), `${label}: the accessors answer as over the raw record`);
  }
  const without = { id: "session", engine: "codex", driver: {}, conversation: {
    read: async () => ({ threadId: null, configuration: {} }), transcript: { hasMessage: async () => false } } };
  const empty = await entries.readState(without);
  assert.equal(empty.changeover, null, "A host that stores no record exposes none");
  assert.equal(changeoverCaughtUp(empty.changeover, "codex"), true);
});

test("a runtime-owned conversation's changeover projection gives the accessors the host record's shape", async () => {
  const storage = createMemoryConversationStorage();
  const predecessor = { segmentId: "codex:t-0", engine: "codex", configuration: {}, binding: { threadId: "t-0" }, seen: {}, successorId: "codex:t-1",
    replacement: { operation: "replace", operationId: "op-1", briefing: "Earlier conversation." } };
  const request = { messageId: "m-7", text: "Continue.", attachments: [], at: "2026-01-01T00:00:00.000Z", origin: "user",
    message: "Continue.", displayMessage: "Continue.", displayAttachments: [], attachmentIds: [], seen: {}, seenThrough: 41,
    attempted: true, threadId: "t-1" };
  // Stored as earlier releases kept it, then upgraded offline to version 4.
  const { metadata } = upgradeConversationRuntimeState({ metadata: { runtime: { version: 3, engine: "codex", lastEngine: "codex",
    segmentId: "codex:t-1", configuration: {}, binding: { threadId: "t-1" }, seen: { "m-1": "v-1" }, seenThrough: 41,
    predecessors: [predecessor], request } }, conversationLog: [] });
  await storage.write("chat", transaction => transaction.writeMetadata(metadata));
  const state = await createConversationEntries({ storage }).readState({ id: "chat", conversation: null });
  const answers = changeoverAnswers(state.changeover);
  // The pending attempt holds the prompt's native fields; the authored ones stay on the runtime's request.
  const { text: _text, attachments: _attachments, at: _at, origin: _origin, ...attempt } = request;
  assert.deepEqual(answers.pending, { codex: attempt, claude: null });
  assert.deepEqual(answers.pendingMessages, [{ engineId: "codex", ...attempt }]);
  assert.deepEqual(answers.caughtUp, { codex: true, claude: false });
  assert.deepEqual(answers.replacement, { engineId: "codex", status: "ready", operationId: "op-1", handover: "Earlier conversation.",
    previous: { engineId: "codex", conversationId: "t-0" } });
  assert.equal(answers.briefingPending, true);
  assert.deepEqual(answers.retiredConversations, []);
});
