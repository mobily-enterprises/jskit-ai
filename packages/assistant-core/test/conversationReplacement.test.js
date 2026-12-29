import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createConversationRuntime, createConversationTranscript, createMemoryConversationStorage } from "../src/server/conversation/index.js";
import { createAiConnectionResolver } from "../../connectors-catalog/src/server/ai.js";

const configuration = { systemPrompt: "Application rule: always quote fees in euros.", integrationId: "assistant" };
const connections = createAiConnectionResolver({
  configuration: { schemaVersion: 1, registrations: {}, integrations: {
    assistant: { provider: "ai", accountMode: "shared", scopes: [], authentication: { method: "none" }, settings: { model: "opencode/mimo-v2.5-free" } }
  } }, authorize: () => ({ applicationId: "test", subjectId: "owner" })
});

async function fixture(t, options = {}) {
  const storage = options.storage || createMemoryConversationStorage();
  const requests = [];
  const runtimes = [];
  const state = { allowed: true, failCommit: false, commitFailures: 0 };
  const failingStorage = { ...storage, write: (id, callback) => storage.write(id, async transaction => {
    const previous = await transaction.readMetadata();
    const result = await callback(transaction);
    const next = await transaction.readMetadata();
    if (state.failCommit && previous.runtime?.replacement && !next.runtime?.replacement) {
      state.commitFailures++;
      throw new Error("Storage offline during replacement commit");
    }
    return result;
  }) };
  function runtime() {
    const value = createConversationRuntime({ storage: failingStorage, connections,
      authorize: () => state.allowed, limits: options.limits, host: options.host,
      fetch: async (_url, init) => {
        const body = JSON.parse(init.body); requests.push(body);
        if (options.fetch) return options.fetch(body, init);
        const text = `Reply ${requests.length}`;
        const chunk = { choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }] };
        return new Response(`data: ${JSON.stringify(chunk)}\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
    });
    runtimes.push(value);
    return value;
  }
  t.after(async () => { for (const value of runtimes) await value.close(); });
  const first = runtime();
  const conversation = await first.open({ id: "one", configuration });
  async function say(text, messageId) { await conversation.send({ text, messageId }); return conversation.wait(); }
  const replacement = async (patch = {}) => ({ operationId: "replace-one", expectedSegmentId: (await conversation.read()).segmentId,
    reason: "renewal", briefing: "Retain the agreed colour: blue.", ...patch });
  return { storage, conversation, first, runtime, requests, state, say, replacement };
}

test("renewal preserves logical history and receipts while subsequent inference carries the system prompt and the saved briefing", async t => {
  const f = await fixture(t);
  await f.say("Keep my context", "first");
  const operation = await f.replacement();
  const result = await f.conversation.replace(operation);
  assert.notEqual(result.segmentId, operation.expectedSegmentId);
  assert.equal(f.requests.length, 1, "Replacement itself does not perform inference");
  await f.say("Continue", "second");
  const sent = f.requests[1].messages;
  // The new thread starts with the conversation's system prompt.
  assert.equal(sent[0].role, "system");
  assert.match(sent[0].content, /^Application rule: always quote fees in euros\./u);
  assert.equal(sent.at(-2).content, "Continue", "The request comes last, before the engine's state note");
  assert.match(sent[1].content, /Retain the agreed colour: blue/);
  assert.match(sent[1].content, /Keep my context/);
  assert.match(sent[1].content, /Reply 1/);
  assert.equal(sent.filter(message => message.content === "Keep my context").length, 0);
  const snapshot = await f.conversation.read();
  assert.deepEqual(snapshot.conversationLog.map(turn => turn.user.text), ["Keep my context", "Continue"]);
  assert.equal((await f.conversation.send({ text: "Keep my context", messageId: "first" })).duplicate, true);
  const retry = await f.conversation.replace(operation);
  assert.equal(retry.duplicate, true);
  assert.equal(retry.segmentId, result.segmentId);
  await assert.rejects(f.conversation.replace({ ...operation, briefing: "Different" }), { code: "conversation_replacement_operation_conflict" });
});

test("completed historical branch markers retain history filtering and admission receipts", async t => {
  const f = await fixture(t);
  await f.say("Retained", "first");
  const previous = await f.say("Discarded", "second");
  const discarded = previous.conversationLog[1];
  await f.storage.write("one", transaction => transaction.updateTurnMetadata(discarded.turnId, {
    runtime: { ...discarded.metadata.runtime, supersededBy: "historical-successor" }
  }));
  assert.deepEqual((await f.conversation.read()).conversationLog.map(turn => turn.user.text), ["Retained"]);
  await f.say("Continue", "third");
  assert.match(JSON.stringify(f.requests[2].messages), /Retained/);
  assert.doesNotMatch(JSON.stringify(f.requests[2].messages), /Discarded/);
  assert.equal((await f.conversation.send({ text: "Discarded", messageId: "second" })).duplicate, true);
  const recorded = await f.storage.read("one", async tx => Promise.all((await tx.listTurnIds()).map(id => tx.readTurn(id))));
  assert.equal(recorded.length, 3);
  assert.equal(recorded[1].metadata.runtime.supersededBy, "historical-successor");
});

test("unfinished historical Undo operations require offline inspection without changing saved state", async t => {
  const f = await fixture(t);
  await f.say("Before", "first");
  const operation = await f.replacement();
  const metadata = await f.storage.read("one", transaction => transaction.readMetadata());
  for (const patch of [{ reason: "rewind" },
    { request: { ...operation, operation: "replace", reason: "rewind" } },
    { request: { ...operation, operation: "replace", throughTurnId: null } },
    { supersededTurns: ["000001"] }]) {
    const saved = structuredClone(metadata);
    saved.runtime.replacement = { request: { ...operation, operation: "replace" }, reason: "renewal", engine: "api",
      configuration, segmentId: "historical-successor", seen: {}, ...patch };
    await f.storage.write("one", transaction => transaction.writeMetadata(saved));
    await assert.rejects(f.runtime().open({ id: "one" }), { code: "conversation_rewind_inspection_before_open" });
    assert.deepEqual(await f.storage.read("one", transaction => transaction.readMetadata()), saved);
    assert.equal((await f.conversation.read()).conversationLog.length, 1);
    assert.equal(f.requests.length, 1);
  }
});

test("an unfinished Undo record (shaped as earlier releases stored it) is still refused at open", async t => {
  const f = await fixture(t);
  await f.say("Kept", "first");
  const undone = (await f.say("Undone", "second")).conversationLog[1];
  const { segmentId } = await f.conversation.read();
  await f.first.close();
  const saved = structuredClone(await f.storage.read("one", transaction => transaction.readMetadata()));
  // An earlier release's Undo saved its pending rewind like this before it finished.
  saved.runtime.replacement = {
    request: { operationId: "undo-one", operation: "replace", expectedSegmentId: segmentId, reason: "rewind", throughTurnId: undone.turnId },
    reason: "rewind", engine: "api", configuration, segmentId: "historical-successor", seen: {}, supersededTurns: [undone.turnId]
  };
  await f.storage.write("one", transaction => transaction.writeMetadata(saved));
  await assert.rejects(f.runtime().open({ id: "one" }), { code: "conversation_rewind_inspection_before_open" });
  assert.deepEqual(await f.storage.read("one", transaction => transaction.readMetadata()), saved);
  assert.equal((await f.storage.read("one", transaction => transaction.listTurnIds())).length, 2);
  assert.equal(f.requests.length, 2);
});

test("an interrupted replacement blocks sending and resumes exactly once after application restart", async t => {
  const f = await fixture(t);
  await f.say("Before", "first");
  const operation = await f.replacement();
  f.state.failCommit = true;
  await assert.rejects(f.conversation.replace(operation), /Storage offline/);
  assert.equal((await f.conversation.read()).status, "replacement-pending");
  await assert.rejects(f.conversation.send({ text: "Too early", messageId: "early" }), { code: "conversation_replacement_pending_before_send" });
  await assert.rejects(f.conversation.configure({ systemPrompt: "Too early" }), { code: "conversation_replacement_pending_before_settings" });
  await f.first.close();
  f.state.failCommit = false;
  const resumed = await f.runtime().open({ id: "one" });
  const result = await resumed.replace(operation);
  await resumed.send({ text: "After", messageId: "after" });
  const saved = await f.storage.read("one", tx => tx.readMetadata());
  assert.equal(saved.runtime.predecessors.length, 1);
  assert.equal(saved.runtime.segmentId, result.segmentId);
  assert.equal((await resumed.wait()).conversationLog.length, 2);
  assert.equal(f.requests.length, 2);
});

test("invalid, stale and forbidden replacement requests do not alter the conversation", async t => {
  const f = await fixture(t);
  const operation = await f.replacement();
  await assert.rejects(f.conversation.replace({ ...operation, expectedSegmentId: "stale" }), { code: "conversation_predecessor_changed" });
  await assert.rejects(f.conversation.replace({ ...operation, reason: "rewind" }), { code: "conversation_replacement_request_invalid" });
  await assert.rejects(f.conversation.replace({ ...operation, reason: "rewind", throughTurnId: "missing" }), { code: "conversation_replacement_request_invalid" });
  await assert.rejects(f.conversation.replace({ ...operation, reason: "rewind", throughTurnId: null }), { code: "conversation_replacement_request_invalid" });
  await assert.rejects(f.conversation.replace({ ...operation, throughTurnId: null }), { code: "conversation_replacement_request_invalid" });
  await assert.rejects(f.conversation.replace({ ...operation, engine: "missing" }), /does not yet support/);
  f.state.allowed = false;
  await assert.rejects(f.conversation.replace(operation), { code: "conversation_forbidden" });
  f.state.allowed = true;
  assert.equal((await f.conversation.read()).segmentId, operation.expectedSegmentId);
  assert.equal((await f.conversation.read()).replacement, null);
});

test("a host-bound conversation's renewal replaces its native conversation and binds the host's successor", async t => {
  const transcript = createConversationTranscript({ storage: createMemoryConversationStorage() });
  let threadId = "ses_before";
  let delivery;
  const released = [];
  const owner = { turns: new Map(), processes: new Map(), monitors: new Map(),
    readSessionState: async () => ({ ok: true, thread: { id: threadId } }),
    async sendPreparedMessage() { throw new Error("A renewal sends no message."); },
    inspectPreparedMessage: async prepared => prepared.project({ accepted: false, messages: [] }),
    interruptPreparedTurn: async () => ({ ok: true }),
    closeSession: async () => ({ ok: true }) };
  const writeDelivery = async value => { delivery = structuredClone(value); };
  // The host's bound OpenCode conversation: releasing its native binding gives it a fresh native thread.
  const conversation = () => ({ sessionId: "main", namespace: "bound-main", engine: "opencode", runtime: { store: {} },
    native: { owner, acquire: async context => ({ key: "bound-main", options: context || {} }), preparation: {
      cleanup: () => ({ sessionId: "main", options: {}, application: {} }),
      interruption: async () => ({}),
      message: async input => ({ key: "bound-main", input, project: value => value }),
      inspection: async input => ({ threadId: input.threadId, inputMessageId: `msg_${input.messageId}`,
        project: () => ({ ok: true, admission: "not-admitted", messageId: input.messageId, threadId: input.threadId }) })
    } },
    admission() {}, prepareInput: async input => input,
    read: async () => ({ threadId, configuration: { model: "native" }, turn: { active: false }, delivery }),
    readStream: async () => ({ messages: [] }),
    identity: { inspect: async conversationId => ({ bindingNames: ["opencode"], previous: { engineId: "opencode", conversationId } }) },
    state: { read: async () => structuredClone(delivery), write: writeDelivery,
      transaction: async callback => callback({ write: writeDelivery, async releaseBinding(replacement) {
        released.push(replacement.previous.conversationId);
        threadId = "ses_after";
      } }) },
    transcript: { history: async () => [], readConversationLog: () => transcript.readConversationLog("main"),
      hasMessage: id => transcript.conversationMessageIdExists("main", id),
      writeUserMessage: input => transcript.writeConversationUserMessage("main", input) } });
  const runtime = createConversationRuntime({ authorize: () => true, host: { conversation } });
  t.after(() => runtime.close());
  const handle = await runtime.open({ id: "main", context: { actor: { id: "owner" } } });
  const { segmentId } = await handle.read();
  assert.equal(segmentId, "opencode:ses_before");
  const receipt = await handle.replace({ operationId: "renew", expectedSegmentId: segmentId, reason: "renewal",
    briefing: "Continue from the saved history." });
  assert.deepEqual(receipt, { operationId: "renew", segmentId: "opencode:ses_after" });
  assert.deepEqual(released, ["ses_before"], "the host released exactly its previous native conversation");
  assert.equal(delivery.replacement.status, "ready");
  assert.equal(delivery.replacement.handover, "Continue from the saved history.");
  assert.equal((await handle.read()).segmentId, "opencode:ses_after");
});

test("carry-over explicitly marks omitted history and rejects an oversized briefing before replacement", async t => {
  const f = await fixture(t, { limits: { maxContinuityCharacters: 800 } });
  await f.say("X".repeat(2500), "first");
  const operation = await f.replacement({ briefing: "" });
  await assert.rejects(f.conversation.replace({ ...operation, briefing: "X".repeat(900) }), /briefing exceeds/);
  assert.equal((await f.conversation.read()).replacement, null);
  await f.conversation.replace(operation);
  await f.say("Continue", "second");
  assert.match(f.requests[1].messages[1].content, /"omittedMessages":1/);
  assert.ok(f.requests[1].messages[1].content.length <= 800);
});

test("host scope belongs to a conversation and cannot be changed through another open handle", async t => {
  const f = await fixture(t);
  const host = { workdir: "/application/one", env: { HOME: "/accounts/one" } };
  const one = await f.first.open({ id: "scoped-one", host, configuration });
  const two = await f.first.open({ id: "scoped-two", host: { workdir: "/application/two" }, configuration });
  await assert.rejects(f.first.open({ id: "scoped-one", host: { workdir: "/application/other" } }), { code: "conversation_host_scope_mismatch" });
  await one.send({ messageId: "one", text: "One" });
  await two.send({ messageId: "two", text: "Two" });
  assert.equal((await one.wait()).conversationLog.length, 1);
  assert.equal((await two.wait()).conversationLog.length, 1);
});


test("interrupted OpenCode integration selection retries the original fresh binding transaction without inference", async t => {
  const directory = await mkdtemp(join(tmpdir(), "opencode-selection-replacement-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const f = await fixture(t, { host: { workdir: directory, execution: {
    start() { assert.fail("Selection must not start a native process or submit a prompt."); },
    stop() { assert.fail("An inert binding has no process to stop."); }
  } } });
  const initial = await f.conversation.read();
  await f.conversation.select({ operationId: "enter-open-code", expectedSegmentId: initial.segmentId,
    engine: "opencode", configuration });
  const original = await f.conversation.read();
  const operation = { operationId: "switch-integration", expectedSegmentId: original.segmentId,
    engine: "opencode", configuration: { ...configuration, integrationId: "flash" } };
  const metadata = await f.storage.read("one", tx => tx.readMetadata());
  f.state.failCommit = true;
  await assert.rejects(f.conversation.select(operation), /Storage offline during replacement commit/);
  const pending = await f.storage.read("one", tx => tx.readMetadata());
  assert.deepEqual(pending.runtime.replacement.request, { ...operation, operation: "select" });
  assert.notEqual(pending.runtime.replacement.binding.directory, metadata.runtime.binding.directory);
  assert.equal((await f.conversation.read()).status, "replacement-pending");
  await assert.rejects(f.conversation.send({ messageId: "premature", text: "Too early" }),
    { code: "conversation_replacement_pending_before_send" });
  await f.first.close();
  f.state.failCommit = false;
  const reopened = await f.runtime().open({ id: "one" });
  const result = await reopened.select(operation);
  assert.equal(result.segmentId, pending.runtime.replacement.segmentId);
  const saved = await f.storage.read("one", tx => tx.readMetadata());
  assert.deepEqual(saved.runtime.binding, pending.runtime.replacement.binding);
  assert.deepEqual(saved.runtime.predecessors.at(-1).binding, metadata.runtime.binding);
  assert.equal(saved.runtime.replacement, undefined);
  assert.equal((await reopened.select(operation)).duplicate, true);
  assert.deepEqual(await f.storage.read("one", tx => tx.readMetadata()), saved);
  assert.equal(f.requests.length, 0);
});

test("interrupted fresh native selection retains its consumer policy and successor on restart", async t => {
  const directory = await mkdtemp(join(tmpdir(), "opencode-fresh-selection-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const f = await fixture(t, { host: { workdir: directory, execution: {
    start() { assert.fail("Selection cannot start native work."); },
    stop() { assert.fail("An inert binding has no process to stop."); }
  } } });
  await f.conversation.select({ operationId: "enter-open-code", expectedSegmentId: (await f.conversation.read()).segmentId,
    engine: "opencode", configuration });
  const original = await f.storage.read("one", tx => tx.readMetadata());
  const operation = { operationId: "fresh-model", expectedSegmentId: original.runtime.segmentId,
    engine: "opencode", configuration: { ...configuration, effort: "high" }, retireNative: true };
  f.state.failCommit = true;
  await assert.rejects(f.conversation.select(operation), /Storage offline during replacement commit/);
  const pending = await f.storage.read("one", tx => tx.readMetadata());
  assert.deepEqual(pending.runtime.replacement.request, { ...operation, operation: "select" });
  assert.notEqual(pending.runtime.replacement.binding.directory, original.runtime.binding.directory);
  assert.equal((await f.conversation.read()).status, "replacement-pending");
  await assert.rejects(f.conversation.send({ messageId: "too-early", text: "Wait for the change" }),
    { code: "conversation_replacement_pending_before_send" });
  await f.first.close();
  f.state.failCommit = false;
  const reopened = await f.runtime().open({ id: "one" });
  const result = await reopened.select(operation);
  const saved = await f.storage.read("one", tx => tx.readMetadata());
  assert.equal(result.segmentId, pending.runtime.replacement.segmentId);
  assert.deepEqual(saved.runtime.binding, pending.runtime.replacement.binding);
  assert.deepEqual(saved.runtime.predecessors.at(-1).binding, original.runtime.binding);
  assert.deepEqual(saved.runtime.predecessors.at(-1).replacement, { ...operation, operation: "select" });
  assert.equal(saved.runtime.replacement, undefined);
  assert.equal((await reopened.select(operation)).duplicate, true);
  assert.deepEqual(await f.storage.read("one", tx => tx.readMetadata()), saved);
  assert.equal(f.requests.length, 0);
});

test("a replacement waits for an unconfirmed delivery in any retained segment", async t => {
  const f = await fixture(t);
  await f.say("Before", "first");
  const operation = await f.replacement();
  const metadata = await f.storage.read("one", transaction => transaction.readMetadata());
  const request = { messageId: "unconfirmed", text: "Was this sent?", attachments: [], at: "2026-12-01T00:00:00.000Z" };
  for (const holder of ["current", "predecessor"]) {
    const saved = structuredClone(metadata);
    if (holder === "current") saved.runtime.request = request;
    else saved.runtime.predecessors.push({ segmentId: "earlier-segment", engine: "api", configuration, binding: null, seen: {},
      successorId: saved.runtime.segmentId, request });
    await f.storage.write("one", transaction => transaction.writeMetadata(saved));
    await assert.rejects(f.conversation.replace(operation), { status: 409, code: "conversation_delivery_uncertain",
      messageCode: "assistant.conversation.pendingDeliveryBeforeReplace",
      message: "Resolve pending delivery before replacing native history. Another engine may be selected while its receipt stays pending." }, holder);
    assert.deepEqual(await f.storage.read("one", transaction => transaction.readMetadata()), saved, `${holder}: nothing changed`);
  }
});

test("a native replacement waits for its predecessor's briefing to be delivered before another replacement", async t => {
  const directory = await mkdtemp(join(tmpdir(), "opencode-briefing-replacement-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const f = await fixture(t, { host: { workdir: directory, execution: {
    start() { assert.fail("Replacement must not start a native process."); },
    stop() { assert.fail("An inert binding has no process to stop."); }
  } } });
  await f.conversation.select({ operationId: "enter-open-code", expectedSegmentId: (await f.conversation.read()).segmentId,
    engine: "opencode", configuration });
  const renewed = await f.conversation.replace({ operationId: "renew-open-code", expectedSegmentId: (await f.conversation.read()).segmentId,
    reason: "renewal", briefing: "Carry the agreed colour: blue." });
  const saved = await f.storage.read("one", transaction => transaction.readMetadata());
  await assert.rejects(f.conversation.replace({ operationId: "renew-again", expectedSegmentId: renewed.segmentId,
    reason: "renewal", briefing: "Carry it again." }), { status: 409, code: "conversation_briefing_before_replacement",
    messageCode: "assistant.conversation.briefingBeforeReplacement",
    message: "Deliver the previous replacement's briefing before replacing native history again." });
  assert.deepEqual(await f.storage.read("one", transaction => transaction.readMetadata()), saved);
  assert.equal(f.requests.length, 0);
});

test("a replacement refuses a saved conversation that changed between its read and its writes", async t => {
  for (const moment of ["write", "release"]) {
    const storage = createMemoryConversationStorage();
    let changeAt = null;
    // Another server moves the conversation to another segment while this replacement runs.
    const racing = { ...storage, async write(id, callback) {
      const replacement = changeAt && (await storage.read(id, transaction => transaction.readMetadata())).runtime?.replacement;
      if (changeAt === "write" && !replacement || changeAt === "release" && replacement && Object.hasOwn(replacement, "binding")) {
        changeAt = null;
        await storage.write(id, async transaction => {
          const metadata = await transaction.readMetadata();
          await transaction.writeMetadata({ ...metadata, runtime: { ...metadata.runtime, segmentId: "another-server-segment" } });
        });
      }
      return storage.write(id, callback);
    } };
    const f = await fixture(t, { storage: racing });
    await f.say("Before", "first");
    const operation = await f.replacement();
    changeAt = moment;
    await assert.rejects(f.conversation.replace(operation), moment === "write"
      ? { status: 409, code: "conversation_replacement_changed_before_write", messageCode: "assistant.conversation.replacementChangedBeforeWrite",
        message: "The saved replacement changed before it could be written." }
      : { status: 409, code: "conversation_replacement_changed_before_release", messageCode: "assistant.conversation.replacementChangedBeforeRelease",
        message: "The saved replacement changed before its binding was released." }, moment);
    assert.equal(changeAt, null, `${moment}: the change happened`);
    const saved = await f.storage.read("one", transaction => transaction.readMetadata());
    assert.equal(saved.runtime.segmentId, "another-server-segment", `${moment}: the other server's segment is kept`);
    assert.deepEqual(saved.runtime.predecessors, [], `${moment}: no predecessor was released`);
  }
});

test("a completed-envelope conversation refuses the API engine and malformed history exclusions before any native work", async t => {
  const directory = await mkdtemp(join(tmpdir(), "opencode-completed-envelope-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const storage = createMemoryConversationStorage();
  const runtime = createConversationRuntime({ engine: "opencode", storage, connections, authorize: () => true, completedEnvelope: true,
    actions: { listDefinitions: () => [], execute: async () => ({}) },
    host: { workdir: directory, execution: {
      start() { assert.fail("A refused request must not start OpenCode."); },
      stop() { assert.fail("An inert binding has no process to stop."); }
    } } });
  t.after(() => runtime.close());
  const conversation = await runtime.open({ id: "one", configuration });
  const segmentId = (await conversation.read()).segmentId;
  const before = await storage.read("one", transaction => transaction.readMetadata());
  const nativeEngine = { status: 400, code: "conversation_completed_envelopes_need_native_engine",
    messageCode: "assistant.conversation.completedEnvelopesNeedNativeEngine", message: "Completed envelopes require a native engine." };
  await assert.rejects(conversation.replace({ operationId: "to-api", expectedSegmentId: segmentId, reason: "engine-change",
    engine: "api", briefing: "Continue." }), nativeEngine);
  await assert.rejects(conversation.select({ operationId: "to-api", expectedSegmentId: segmentId, engine: "api" }), nativeEngine);
  const exclusions = { status: 400, code: "conversation_invalid_message", messageCode: "assistant.conversation.historyExclusionsInvalid",
    message: "Native history exclusions require a server-owned completed application wake and exact message IDs." };
  for (const [label, options] of [
    ["duplicate ids", { excludedMessageIds: ["m-1", "m-1"] }],
    ["a blank id", { excludedMessageIds: ["m-1", " "] }],
    ["an id over 128 characters", { excludedMessageIds: ["x".repeat(129)] }],
    ["an id that is not text", { excludedMessageIds: [7] }],
    ["ids that are not a list", { excludedMessageIds: "m-1" }],
    ["another option", { excludedMessageIds: [], keepAttachments: true }],
    ["options that are a list", ["m-1"]],
    ["no options object", null]
  ]) {
    await assert.rejects(conversation.wake({ messageId: "event-1", text: "An application event." }, options), exclusions, label);
  }
  assert.deepEqual(await storage.read("one", transaction => transaction.readMetadata()), before, "Nothing was saved");
  assert.deepEqual((await conversation.read()).conversationLog, []);
});

test("a native replacement refuses a predecessor whose saved identity another server changes before its inspection or its release", async t => {
  for (const moment of ["inspection", "release"]) await t.test(moment, async t => {
    const directory = await mkdtemp(join(tmpdir(), "opencode-predecessor-race-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const storage = createMemoryConversationStorage();
    let changeAt = null;
    const otherServer = id => storage.write(id, async transaction => {
      const metadata = await transaction.readMetadata();
      await transaction.writeMetadata({ ...metadata, runtime: { ...metadata.runtime,
        binding: { ...metadata.runtime.binding, sessionId: "ses_another_server" } } });
    });
    // Another server records another native conversation for this segment: once the replacement has read the saved
    // conversation (before it inspects its predecessor), or as it first writes (after that inspection).
    const racing = { ...storage,
      async read(id, callback) {
        const result = await storage.read(id, callback);
        if (changeAt === "inspection") { changeAt = null; await otherServer(id); }
        return result;
      },
      async write(id, callback) {
        if (changeAt === "release") { changeAt = null; await otherServer(id); }
        return storage.write(id, callback);
      } };
    const f = await fixture(t, { storage: racing, host: { workdir: directory, execution: {
      start() { assert.fail("Replacement must not start a native process."); },
      stop() { assert.fail("An inert binding has no process to stop."); }
    } } });
    await f.conversation.select({ operationId: "enter-open-code", expectedSegmentId: (await f.conversation.read()).segmentId,
      engine: "opencode", configuration });
    // The OpenCode predecessor has started its native conversation.
    await storage.write("one", async transaction => {
      const metadata = await transaction.readMetadata();
      await transaction.writeMetadata({ ...metadata, runtime: { ...metadata.runtime,
        binding: { ...metadata.runtime.binding, sessionId: "ses_predecessor" } } });
    });
    const operation = await f.replacement();
    changeAt = moment;
    await assert.rejects(f.conversation.replace(operation), moment === "inspection"
      ? { status: 409, code: "conversation_predecessor_incomplete", messageCode: "assistant.conversation.predecessorIncomplete",
        message: "The native predecessor identity changed or is incomplete." }
      : { status: 409, code: "conversation_predecessor_changed_before_release", messageCode: "assistant.conversation.predecessorChangedBeforeRelease",
        message: "The native predecessor identity changed before its binding was released." }, moment);
    assert.equal(changeAt, null, `${moment}: the change happened`);
    const saved = await storage.read("one", transaction => transaction.readMetadata());
    assert.equal(saved.runtime.binding.sessionId, "ses_another_server", `${moment}: the other server's native conversation is kept`);
    assert.equal(saved.runtime.segmentId, operation.expectedSegmentId, `${moment}: no successor segment was committed`);
    assert.equal(f.requests.length, 0);
  });
});
