import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { conversationStop, createConversationRuntime, createMemoryConversationStorage } from "../src/server/conversation/index.js";
import {
  createScopedConversationHandle,
  deletePersistentConversation,
  runScopedConversationTurn,
  scopedConversationInput,
  stopPersistentConversation
} from "../src/server/conversation/providers/scoped.js";
import { createCodexConversationDriver } from "../src/server/conversation/providers/codexDriver.js";
import { createOpenCodeConversationDriver } from "../src/server/conversation/providers/opencodeDriver.js";

// A scoped Codex or OpenCode conversation's Stop records the stop the runtime gives it: the time limit's, not one made
// again from the handle's person, which made a time limit read as that person's Stop.
const person = { actor: { id: "kim", displayName: "Kim Ito" } };
const timeLimit = conversationStop(person, { timeLimit: true });

test("a scoped Codex conversation's Stop records the stop it is given", async () => {
  const recorded = [];
  const driver = createCodexConversationDriver({ host: { workdir: tmpdir() } });
  const handle = await driver.open({ conversation: { sessionId: "session", namespace: "scoped", engine: "codex",
    native: { scoped: { conversationId: "native-1", context: person },
      runOwner: { async stopConversation(_sessionId, _input, _context, options) { recorded.push(options?.stop); return { ok: true }; } },
      preparation: { cleanup: () => ({}) } } } });
  await handle.cancel({ input: {}, context: person, stop: timeLimit });
  assert.deepEqual(recorded.map(stop => [stop?.message, stop?.stopped?.by]), [[timeLimit.message, "timeLimit"]]);
});

test("a scoped OpenCode conversation's Stop records the stop it is given", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "jskit-scoped-stop-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const recorded = [];
  const driver = createOpenCodeConversationDriver({ host: { workdir: directory, conversation: () => null } });
  const handle = await driver.open({ conversation: { sessionId: "session", namespace: "scoped", engine: "opencode",
    native: { scoped: { conversationId: "native-1", context: person },
      owner: { async stopPreparedConversation(_prepared, _input, stop) { recorded.push(stop); return { ok: true }; } },
      preparation: { existing: async () => ({}), cleanup: () => ({}) } } } });
  await handle.cancel({ input: {}, context: person, stop: timeLimit });
  assert.deepEqual(recorded.map(stop => [stop?.message, stop?.stopped?.by]), [[timeLimit.message, "timeLimit"]]);
});

/**
 * A host's admitted ephemeral operations, answering as the host does: each call is traced, and `answers` replaces an
 * operation's answer. `wait` may wait on the turn's signal, as a host's wait does.
 */
function ephemeralOperations(answers = {}) {
  const trace = [];
  const answer = (name, fallback) => async (_scope, request, options) => {
    trace.push([name, request.conversationId, request.runId]);
    return answers[name] ? answers[name](request, options) : fallback;
  };
  return { trace, operations: {
    createEphemeralConversation: answer("create", { conversationId: "helper-1" }),
    startEphemeralConversationTurn: answer("start", { runId: "run-1", status: "inProgress" }),
    waitForEphemeralConversationTurn: answer("wait", { status: "completed", rawText: "The answer." }),
    stopEphemeralConversation: answer("stop", { ok: true })
  } };
}

test("a scoped turn creates its helper conversation, announces it and its turn, and answers with the helper's text", async () => {
  const { trace, operations } = ephemeralOperations();
  const events = [];
  const result = await runScopedConversationTurn({ operations, input: { prompt: "Summarise the invoice." },
    context: { onEvent: event => { events.push(event); } }, executionProfile: { model: "helper" } });
  assert.deepEqual(result, { status: "completed", rawText: "The answer.", threadId: "helper-1", turnId: "run-1", text: "The answer.",
    executionProfile: { model: "helper" } });
  assert.deepEqual(events, [{ type: "thread", threadId: "helper-1" }, { type: "turn", threadId: "helper-1", turnId: "run-1", status: "inProgress" }]);
  assert.deepEqual(trace, [["create", undefined, undefined], ["start", "helper-1", undefined], ["wait", "helper-1", "run-1"]]);

  const existing = ephemeralOperations();
  const resumed = await runScopedConversationTurn({ operations: existing.operations, input: { threadId: "helper-9", message: "Again." } });
  assert.equal(resumed.threadId, "helper-9");
  assert.deepEqual(existing.trace.map(([name]) => name), ["start", "wait"], "a given conversation is not created again");

  for (const [status, error, shown] of [["failed", "The model refused.", "The model refused."],
    ["cancelled", undefined, "The helper stopped before completing its answer."], ["interrupted", "", "The helper stopped before completing its answer."]]) {
    const ended = ephemeralOperations({ wait: () => ({ status, error, message: "Partial" }) });
    const answer = await runScopedConversationTurn({ operations: ended.operations, input: { prompt: "Go." } });
    assert.equal(answer.ok, false, status);
    assert.equal(answer.error, shown, status);
    assert.equal(answer.text, "Partial");
  }
});

test("a scoped turn passes on a refused create or start, and refuses a created helper with no identity", async () => {
  const refusedCreate = ephemeralOperations({ create: () => ({ ok: false, error: "No helper quota.", code: "quota" }) });
  assert.deepEqual(await runScopedConversationTurn({ operations: refusedCreate.operations, input: { prompt: "Go." } }),
    { ok: false, error: "No helper quota.", code: "quota" });
  assert.deepEqual(refusedCreate.trace.map(([name]) => name), ["create"]);

  for (const created of [{}, { conversationId: "  " }]) {
    const nameless = ephemeralOperations({ create: () => created });
    await assert.rejects(runScopedConversationTurn({ operations: nameless.operations, input: { prompt: "Go." } }),
      { message: "The helper did not return its conversation identity." });
    assert.deepEqual(nameless.trace.map(([name]) => name), ["create"], "nothing starts without the helper's identity");
  }

  const refusedStart = ephemeralOperations({ start: () => ({ ok: false, error: "The helper is busy." }) });
  assert.deepEqual(await runScopedConversationTurn({ operations: refusedStart.operations, input: { prompt: "Go." } }),
    { ok: false, error: "The helper is busy.", threadId: "helper-1" });
  assert.deepEqual(refusedStart.trace.map(([name]) => name), ["create", "start"]);
});

test("a scoped turn stopped while it starts or runs stops its helper, and a stop the helper cannot confirm is the turn's error", async () => {
  // Stopped while its turn was being announced: the helper's turn is stopped before any wait.
  const early = new AbortController();
  const startedThenStopped = ephemeralOperations();
  const onEvent = event => { if (event.type === "turn") early.abort(new Error("Stopped by Kim.")); };
  await assert.rejects(runScopedConversationTurn({ operations: startedThenStopped.operations, input: { prompt: "Go." },
    context: { signal: early.signal, onEvent } }), { message: "Stopped by Kim." });
  assert.deepEqual(startedThenStopped.trace.map(([name]) => name), ["create", "start", "stop"]);
  const unconfirmedEarly = ephemeralOperations({ stop: () => ({ ok: false, error: "The helper did not stop.", code: "stop_unconfirmed" }) });
  const again = new AbortController();
  assert.deepEqual(await runScopedConversationTurn({ operations: unconfirmedEarly.operations, input: { prompt: "Go." },
    context: { signal: again.signal, onEvent: event => { if (event.type === "turn") again.abort(new Error("Stopped by Kim.")); } } }),
  { ok: false, error: "The helper did not stop.", code: "stop_unconfirmed", threadId: "helper-1", turnId: "run-1" });

  // Stopped while it runs: the stop goes to the helper, and the turn ends with the stop's reason once it is confirmed.
  for (const [stopAnswer, expected] of [[{ ok: true }, { message: "Stopped by Kim." }],
    [{ ok: false, code: "stop_unconfirmed" }, { message: "The helper could not confirm a stop.", code: "stop_unconfirmed" }],
    [{ ok: false, error: "The helper is still writing.", code: "stop_unconfirmed" }, { message: "The helper is still writing.", code: "stop_unconfirmed" }]]) {
    const controller = new AbortController();
    const running = ephemeralOperations({
      wait: (_request, options) => new Promise((resolve) => {
        options.signal.addEventListener("abort", () => resolve({ status: "interrupted" }), { once: true });
        controller.abort(new Error("Stopped by Kim."));
      }),
      stop: () => stopAnswer
    });
    await assert.rejects(runScopedConversationTurn({ operations: running.operations, input: { prompt: "Go." }, context: { signal: controller.signal } }),
      (error) => {
        assert.equal(error.message, expected.message);
        assert.equal(error.code, expected.code);
        if (stopAnswer.ok === false) assert.equal(error.cause?.message, "Stopped by Kim.", "the stop's reason stays its cause");
        return true;
      }, JSON.stringify(stopAnswer));
    assert.deepEqual(running.trace.map(([name, conversationId, runId]) => [name, conversationId, runId]),
      [["create", undefined, undefined], ["start", "helper-1", undefined], ["wait", "helper-1", "run-1"], ["stop", "helper-1", "run-1"]]);
  }

  const before = new AbortController();
  before.abort(new Error("Stopped before it began."));
  const none = ephemeralOperations();
  await assert.rejects(runScopedConversationTurn({ operations: none.operations, input: { prompt: "Go." }, context: { signal: before.signal } }),
    { message: "Stopped before it began." });
  assert.deepEqual(none.trace, [], "a turn stopped before it began creates nothing");
});

test("a runtime's scoped turn requires the host's admitted operations", async t => {
  const runtime = createConversationRuntime({ storage: createMemoryConversationStorage(), authorize: () => true });
  t.after(() => runtime.close());
  const { operations } = ephemeralOperations();
  for (const missing of Object.keys(operations)) {
    const partial = { ...operations };
    delete partial[missing];
    await assert.rejects(runtime.runScopedTurn({ operations: partial, input: { prompt: "Go." } }),
      { name: "TypeError", message: "A scoped turn requires its existing admitted conversation operations." }, missing);
  }
  await assert.rejects(runtime.runScopedTurn({ input: { prompt: "Go." } }),
    { name: "TypeError", message: "A scoped turn requires its existing admitted conversation operations." });
  assert.equal((await runtime.runScopedTurn({ operations, input: { prompt: "Go." } })).text, "The answer.");
});

test("a scoped handle refuses another conversation's input, and a release it cannot confirm", async () => {
  const bind = scopedConversationInput("native-1");
  assert.deepEqual(bind({ messageId: "m1" }), { messageId: "m1", conversationId: "native-1" });
  assert.deepEqual(bind({ conversationId: " native-1 " }), { conversationId: "native-1" });
  assert.throws(() => bind({ conversationId: "native-2" }), { name: "TypeError", message: "This operation belongs to a different scoped conversation." });

  const sent = [];
  let release = { ok: true };
  const handle = createScopedConversationHandle({ conversationId: "native-1", sendNative: async input => { sent.push(input); return { ok: true }; },
    readNative: async () => ({}), waitNative: async () => ({}), cancel: async () => ({}), deleteConversation: async input => ({ deleted: input }),
    disposeOpening: async () => release });
  await assert.rejects(handle.sendNative({ input: { conversationId: "native-2", text: "Hi" }, context: {} }),
    { name: "TypeError", message: "This operation belongs to a different scoped conversation." });
  assert.deepEqual(sent, [], "nothing reaches another conversation");
  assert.deepEqual(await handle.dispose(), { ok: true });
  assert.deepEqual(await handle.dispose({ input: {}, context: {} }), { deleted: { conversationId: "native-1" } });
  for (const [answer, message] of [[{ ok: false }, "Scoped cleanup could not be confirmed."],
    [{ ok: false, error: "The helper process is still running.", code: "cleanup_unconfirmed" }, "The helper process is still running."]]) {
    release = answer;
    await assert.rejects(handle.dispose(), (error) => {
      assert.equal(error.message, message);
      assert.equal(error.ok, false);
      assert.equal(error.code, answer.code);
      return true;
    });
  }
});

/** A host's temporary conversation records: saves merge into the record, and each call is traced. */
function persistentRecords(trace, { failDelete = "" } = {}) {
  const retained = new Map([["first", { providerConversationId: "native-a", runId: "run-a" }],
    ["second", { providerConversationId: "native-b", runId: "" }]]);
  const operations = {
    async stopConversation(sessionId, input, context) { trace.push(["stop", sessionId, input, context.binding]); return { ok: true }; },
    async deleteConversation(sessionId, input, context) {
      trace.push(["delete", sessionId, input, context.binding]);
      return input.conversationId === failDelete ? { ok: false, error: "The helper's history could not be deleted." } : { ok: true };
    }
  };
  const records = {
    async save(_context, record, patch) { trace.push(["save", patch]); return { ...record, ...patch }; },
    retained: () => [...retained],
    select: (record, binding) => ({ ...record, ...binding }),
    input: (record, input = {}) => ({ conversationId: record.providerConversationId, ...input }),
    async release(_context, record, key) { trace.push(["release", key]); retained.delete(key); return record; },
    async delete(_context, record, sessionId) { trace.push(["records.delete", record.conversationId, sessionId]); }
  };
  const projection = { context: (context, record) => ({ ...context, binding: record.providerConversationId }) };
  return { operations, records, projection };
}

test("deleting a temporary conversation closes it, stops then deletes each retained binding, and saves the error of one that fails", async () => {
  const trace = [];
  const record = { conversationId: "temp-1", providerConversationId: "native-b", state: "open" };
  const result = await deletePersistentConversation({ sessionId: "session", record, context: { actor: "kim" }, ...persistentRecords(trace) });
  assert.deepEqual(result, { ok: true, deleted: true, conversationId: "temp-1" });
  assert.deepEqual(trace, [
    ["save", { state: "closing", error: "" }],
    ["stop", "session", { conversationId: "native-a", runId: "run-a" }, "native-a"],
    ["delete", "session", { conversationId: "native-a" }, "native-a"],
    ["release", "first"],
    ["stop", "session", { conversationId: "native-b", runId: "" }, "native-b"],
    ["delete", "session", { conversationId: "native-b" }, "native-b"],
    ["release", "second"],
    ["records.delete", "temp-1", "session"]
  ]);

  const failed = [];
  await assert.rejects(deletePersistentConversation({ sessionId: "session", record, context: { actor: "kim" },
    ...persistentRecords(failed, { failDelete: "native-b" }) }), { message: "The helper's history could not be deleted." });
  assert.deepEqual(failed.map(([name, value]) => name === "save" ? [name, value] : name), [
    ["save", { state: "closing", error: "" }], "stop", "delete", "release", "stop", "delete",
    ["save", { error: "The helper's history could not be deleted." }]
  ], "the binding that failed is kept, the record is not deleted, and its error is saved");
});

test("stopping a temporary conversation stops its bound native turn and saves it interrupted", async () => {
  const trace = [];
  const host = persistentRecords(trace);
  const bound = { conversationId: "temp-1", providerConversationId: "native-a", runId: "run-a" };
  assert.deepEqual(await stopPersistentConversation({ sessionId: "session", record: bound, context: {}, ...host }),
    { ok: true, status: "interrupted", conversationId: "temp-1" });
  assert.deepEqual(trace, [["stop", "session", { conversationId: "native-a", runId: "run-a" }, "native-a"],
    ["save", { status: "interrupted", error: "" }]]);
  trace.length = 0;
  await stopPersistentConversation({ sessionId: "session", record: { conversationId: "temp-2", providerConversationId: "" }, context: {}, ...host });
  assert.deepEqual(trace, [["save", { status: "interrupted", error: "" }]], "an unbound conversation has no native turn to stop");
  host.operations.stopConversation = async () => ({ ok: false, error: "The helper did not stop." });
  trace.length = 0;
  await assert.rejects(stopPersistentConversation({ sessionId: "session", record: bound, context: {}, ...host }), { message: "The helper did not stop." });
  assert.deepEqual(trace, [], "a stop that failed saves nothing");
});

test("a runtime whose open conversation's cleanup is not confirmed refuses to close, naming it, and closes once cleanup is confirmed", async () => {
  const closes = [];
  let closed = { ok: false, error: "The helper's process is still running.", code: "cleanup_unconfirmed" };
  const runOwner = { closeSession: async (sessionId, cleanup) => { closes.push([sessionId, cleanup]); return closed; } };
  for (const name of ["startConversationTurn", "readConversation", "waitForConversationTurn", "stopConversation", "deleteConversation"]) {
    runOwner[name] = async () => assert.fail(`${name} is not part of closing`);
  }
  const runtime = createConversationRuntime({ storage: createMemoryConversationStorage(), authorize: () => true,
    host: { workdir: tmpdir(), conversation: ({ id }) => ({ sessionId: id, namespace: "scoped", engine: "codex",
      native: { scoped: { conversationId: "native-1", context: person }, runOwner,
        preparation: { cleanup: options => ({ cleanup: options }) } } }) } });
  await runtime.open({ id: "session", context: person, representation: "native" });
  // Cleanup through the open entry's namespace names that entry's own conversation.
  await assert.rejects(runtime.disposeNative({ namespace: "scoped", sessionId: "another", context: person, options: {} }), (error) => {
    assert.equal(error.statusCode, 409);
    assert.equal(error.code, "conversation_cleanup_needs_original_conversation");
    assert.equal(error.messageCode, "assistant.conversation.cleanupNeedsOriginalConversation");
    return true;
  });
  assert.deepEqual(closes, [], "another conversation's cleanup closes nothing");
  await assert.rejects(runtime.close(), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.message, "Some conversations could not be safely closed. Restore their storage or execution host and retry close().");
    assert.deepEqual(error.errors.map(failure => [failure.message, failure.code]), [["The helper's process is still running.", "cleanup_unconfirmed"]]);
    return true;
  });
  assert.deepEqual(closes, [["session", { cleanup: person }]]);
  closed = { ok: true };
  await runtime.close();
  assert.equal(closes.length, 2, "close() retried the cleanup it could not confirm");
});
