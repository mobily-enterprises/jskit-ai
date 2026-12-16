import assert from "node:assert/strict";
import test from "node:test";
import { createOpenCodeSharedRuntime } from "../src/server/conversation/openCodeRuntime.js";
import { openCodeMessageError } from "../src/server/conversation/openCodeTurn.js";
import { hostNoteText } from "../src/server/conversation/afterCompaction.js";

const SESSION_ID = "session-a";
const KEY = `project\0${SESSION_ID}`;
const THREAD_ID = "ses_native";
const INPUT_ID = "msg_input";
const CONNECTION = { modelProviderId: "provider", canonicalUrl: "https://provider.invalid", fingerprint: "account", endpointCode: "api" };
const SELECTION = { agentId: "jskit-assistant", modelId: "model", modelProviderId: "provider", variantId: "" };
const MODEL = { id: "model", providerID: "provider" };
// The id the host addresses the conversation by, which it hands over with the turn.
const HOST_CONVERSATION_ID = "conversation-7";

// A native OpenCode session whose turn is busy: its events are recorded and
// sent when the test says, and every prompt joins its history as a user row.
// The person's input is already there, so its prompt adds no second row.
function nativeOpenCode() {
  const rows = [
    { id: INPUT_ID, type: "user", time: { created: 1 } },
    { id: "msg_step", type: "assistant", text: "Reading the files.", finish: "tool-calls", time: { created: 2, completed: 3 } }
  ];
  let busy = true;
  const pending = [];
  let waiting = null;
  const prompts = [];
  const prompted = Promise.withResolvers();
  const client = {
    async health() { return { healthy: true }; },
    async prepareDirectory() {},
    async readSession(id) { return { id }; },
    async switchModel() {},
    async switchAgent() {},
    async messages() { return [...rows]; },
    async sessionStatus() { return { type: busy ? "busy" : "idle" }; },
    async prompt(sessionId, input) {
      if (input.id === INPUT_ID) return { id: input.id };
      prompts.push({ sessionId, ...input });
      rows.push({ id: input.id, type: "user", time: { created: rows.length + 1 },
        content: [{ type: "text", text: input.prompt.text }] });
      busy = true;
      prompted.resolve();
      return { id: input.id };
    },
    async interrupt() { busy = false; return true; },
    async *events(_sessionId, { onReady, signal }) {
      onReady();
      for (;;) {
        while (!pending.length) {
          waiting = Promise.withResolvers();
          const abort = () => waiting.reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
          try { await waiting.promise; }
          finally { signal.removeEventListener("abort", abort); }
        }
        yield pending.shift();
      }
    },
    forDirectory() { return client; }
  };
  return {
    prompts,
    prompted: prompted.promise,
    create: () => ({ client, async stop() { return { exited: true }; } }),
    emit(data) {
      pending.push({ data, event: "message", id: "" });
      waiting?.resolve();
    },
    answer(text) {
      rows.push({ id: "msg_answer", type: "assistant", text, finish: "stop", time: { created: rows.length + 1, completed: rows.length + 2 } });
      busy = false;
    }
  };
}

// A logger that keeps its warnings.
function recordingLogger() {
  const warnings = [];
  return { warnings, warn(fields, message) { warnings.push({ fields, message }); }, info() {}, error() {}, debug() {} };
}

function server(native, afterCompaction, { logger = recordingLogger(), conversationId = HOST_CONVERSATION_ID } = {}) {
  const runtime = createOpenCodeSharedRuntime({ afterCompaction, logger });
  const saved = { run: null, answers: [] };
  const active = Promise.withResolvers();
  async function writeRun(turn, state, error = "") {
    saved.run = { state, error, turnId: turn.id, inputMessageId: turn.inputMessageId };
    if (state === "active") active.resolve();
  }
  const projection = {
    messageId: (id, role) => `${id}:${role}`, readError: openCodeMessageError, reasoning: async () => {},
    store: {
      async writeConversationAssistantMessage(_sessionId, message) { saved.answers.push(message.text); return { assistant: message }; },
      updateConversationStream() {}, completeConversationStreamMessage() {}
    },
    publishTurn: async () => {}, publishStream: async () => {}
  };
  const monitor = {
    prepare() { return { fields: {} }; },
    create(_target, _turn, _metadata, options) {
      return {
        eventReady: options.eventReady,
        observation: () => ({ readError: openCodeMessageError, onEvent() {}, failure() {}, closed() {} }),
        finalResponse: { readError: openCodeMessageError, agent: SELECTION.agentId, model: MODEL, pollMs: 5 },
        writeRun,
        projectMessages: (messages, options) => runtime.writeConversationProjection(SESSION_ID, messages, options, projection),
        completeResult: async (_turn, { failure }) => failure,
        onRetired() {}
      };
    },
    onError() {}
  };
  const failure = error => { throw error; };
  const release = {
    ownsTarget: () => true, async beforeRelease() {}, async onRemoved() {}, async closeTerminals() {}, async afterRelease() {}, failure
  };
  const processPreparation = {
    key: KEY, connection: CONNECTION, failure, async onFailure() {},
    async configure() {
      return {
        target: { sessionId: SESSION_ID, upstreamSessionId: THREAD_ID, workdir: "/work/a", projectContextRoot: "/work",
          connection: CONNECTION, selection: SELECTION, helperModelId: "" },
        async prepareServer() { return { create: async () => native.create(), options: {}, connections: [CONNECTION] }; }
      };
    }
  };
  const session = { selection: SELECTION, model: MODEL, identity: { async write() {}, async publish() {} } };
  return {
    runtime, saved, logger,
    shutdown: () => runtime.invalidateRuntimes({ reason: "server-shutdown" }, { release }),
    // The person's message starts the turn, sent as the application sends one, with the host's conversation id.
    async running() {
      const sent = await runtime.sendPreparedMessage({
        key: KEY, input: { id: INPUT_ID, threadId: THREAD_ID, workdir: "/work/a" }, project: value => value,
        application: {
          writeRun, monitor, conversationId,
          commit: async () => ({ turnId: INPUT_ID }),
          prepare: async () => ({ process: processPreparation, session }),
          prompt: async () => ({ agent: SELECTION.agentId, model: MODEL, prompt: { text: "Tidy the project." },
            beforeDispatch: async () => {} })
        }
      }, {});
      assert.equal(sent.delivered, true, JSON.stringify(sent.failure?.error?.message));
      await active.promise;
      // Wrapped, so that this async function does not wait for the monitor itself.
      return { monitor: runtime.monitors.get(KEY) };
    }
  };
}

// Fails with `waited` unless `promise` settles within two seconds.
async function within(promise, waited) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(waited)), 2_000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

// What afterCompaction was called with, and a promise that settles on its first call.
function recordedCallback(answer) {
  const calls = [];
  const called = Promise.withResolvers();
  return {
    calls,
    called: called.promise,
    afterCompaction(details) {
      calls.push(details);
      called.resolve();
      return answer();
    }
  };
}

const COMPACTED = { type: "session.compacted", properties: { sessionID: THREAD_ID } };

test("OpenCode's compaction mid-turn calls afterCompaction once and steers its text into the same busy turn as a host note", { timeout: 5_000 }, async t => {
  const native = nativeOpenCode();
  const callback = recordedCallback(() => "Re-read the plan before you go on.");
  const running = server(native, callback.afterCompaction);
  t.after(() => running.shutdown());
  const { monitor } = await running.running();
  native.emit({ type: "session.compacted", properties: { sessionID: "ses_other" } });
  native.emit(COMPACTED);
  await within(native.prompted, "The host note was not steered into the turn");
  assert.deepEqual(callback.calls, [{ conversationId: HOST_CONVERSATION_ID, turnId: INPUT_ID, trigger: "auto" }],
    "the host's own conversation id, never the native session's");
  assert.equal(native.prompts.length, 1);
  const [note] = native.prompts;
  assert.equal(note.sessionId, THREAD_ID, "the note goes to the turn's own busy session");
  assert.equal(note.delivery, "steer");
  assert.deepEqual(note.prompt, { text: hostNoteText("Re-read the plan before you go on.") });
  assert.deepEqual([note.agent, note.model], [SELECTION.agentId, MODEL], "the note keeps the turn's agent and model");
  assert.match(note.id, /^msg_jskit_note_[0-9a-f]+$/u, "the note's native id marks it as the application's");
  native.answer("Done.");
  await within(monitor, "The turn did not end once its answer arrived");
  assert.deepEqual(running.saved.run, { state: "completed", error: "", turnId: INPUT_ID, inputMessageId: INPUT_ID },
    "the turn stays the person's turn, its answer after the note its own");
  assert.ok(running.saved.answers.includes("Done."));
  assert.equal(callback.calls.length, 1);
});

test("an empty afterCompaction answer steers nothing into the OpenCode turn", { timeout: 5_000 }, async t => {
  const native = nativeOpenCode();
  const callback = recordedCallback(async () => "");
  const running = server(native, callback.afterCompaction);
  t.after(() => running.shutdown());
  const { monitor } = await running.running();
  native.emit(COMPACTED);
  await within(callback.called, "afterCompaction was not called after the compaction");
  native.answer("Done.");
  await within(monitor, "The turn did not end once its answer arrived");
  assert.deepEqual(native.prompts, []);
  assert.equal(running.saved.run.state, "completed");
  assert.equal(callback.calls.length, 1);
});

test("a throwing afterCompaction is logged and leaves the OpenCode turn untouched", { timeout: 5_000 }, async t => {
  const native = nativeOpenCode();
  const callback = recordedCallback(() => { throw new Error("The host is down."); });
  const running = server(native, callback.afterCompaction);
  t.after(() => running.shutdown());
  const { monitor } = await running.running();
  native.emit(COMPACTED);
  await within(callback.called, "afterCompaction was not called after the compaction");
  native.answer("Done.");
  await within(monitor, "The turn did not end once its answer arrived");
  assert.deepEqual(native.prompts, []);
  assert.deepEqual(running.saved.run, { state: "completed", error: "", turnId: INPUT_ID, inputMessageId: INPUT_ID });
  assert.equal(running.logger.warnings.length, 1);
  const [{ fields, message }] = running.logger.warnings;
  assert.deepEqual({ ...fields, error: fields.error.message },
    { error: "The host is down.", conversationId: HOST_CONVERSATION_ID, turnId: INPUT_ID, trigger: "auto" });
  assert.equal(typeof message, "string");
});

test("a turn whose host gave no conversation id is not reported to afterCompaction, and the skip is logged", { timeout: 5_000 }, async t => {
  const native = nativeOpenCode();
  const callback = recordedCallback(() => "Re-read the plan.");
  const running = server(native, callback.afterCompaction, { conversationId: "" });
  t.after(() => running.shutdown());
  const { monitor } = await running.running();
  native.emit(COMPACTED);
  native.answer("Done.");
  await within(monitor, "The turn did not end once its answer arrived");
  assert.deepEqual(callback.calls, []);
  assert.deepEqual(native.prompts, []);
  assert.equal(running.saved.run.state, "completed");
  assert.deepEqual(running.logger.warnings.map(warning => warning.fields), [{ turnId: INPUT_ID, trigger: "auto" }]);
});
