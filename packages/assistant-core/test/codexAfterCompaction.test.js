import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryConversationStorage } from "../src/server/conversation/memoryStorage.js";
import { createConversationTranscript } from "../src/server/conversation/transcript.js";
import { createConversationStreams } from "../src/server/conversation/streams.js";
import { CodexAppServerAgentProvider } from "../src/server/conversation/codexProvider.js";
import { createCodexAppServerRunOwner } from "../src/server/conversation/codexTurn.js";
import { hostNoteText } from "../src/server/conversation/afterCompaction.js";

// The host's afterCompaction on the Codex engine: once Codex finishes compacting the running turn's context, the
// host's text is steered into that same turn as a host note, from recorded native notifications.

const SESSION = "conversation-1";
const THREAD = "thread-1";
const TURN = "turn-1";

async function compactionFixture(t, afterCompaction) {
  const warnings = [];
  const storage = createMemoryConversationStorage();
  const streams = createConversationStreams();
  const f = {
    run: { id: "codex_app_server", state: "active", providerStatus: "inProgress", providerThreadId: THREAD,
      providerTurnId: TURN, inputSource: "chat", outerTurnId: "request-1", events: [] },
    requests: [],
    observationFailures: [],
    calls: [],
    steered: Promise.withResolvers(),
    warnings
  };
  let mutation = Promise.resolve();
  const store = {
    ...createConversationTranscript({ storage }),
    async readAgentRun() { return structuredClone(f.run); },
    async writeAgentRunEvent(_sessionId, _runId, { event, patch }) {
      f.run = { ...f.run, ...structuredClone(patch), events: [...f.run.events, structuredClone(event)] };
      return structuredClone(f.run);
    },
    mutateSession(_sessionId, operation) {
      mutation = mutation.catch(() => null).then(operation);
      return mutation;
    },
    async readMetadataValue() { return null; },
    updateConversationStream: streams.update,
    completeConversationStreamMessage: streams.complete,
    clearConversationStream: streams.clear,
    readConversationStream: streams.read
  };
  // A provider on a recorded native connection: each request is kept in `requests`.
  const provider = new CodexAppServerAgentProvider({}, { credentials: { assertCurrent() {} } });
  t.after(() => provider.close());
  provider.client = { isOpen: () => true, close() {}, async request(method, params) {
    f.requests.push([method, params]);
    if (method === "turn/steer") f.steered.resolve(params);
    return { turnId: params.expectedTurnId };
  } };
  provider.failObservation = error => { f.observationFailures.push(error); };
  const runtime = { store, async getSession(sessionId) { return { sessionId, agentRuns: [structuredClone(f.run)] }; } };
  const owner = createCodexAppServerRunOwner({
    createRuntime: async () => runtime,
    createStore: async () => store,
    acquireProvider: async () => provider,
    afterCompaction: details => { f.calls.push(details); return afterCompaction(details); },
    logger: { debug() {}, info() {}, error() {}, warn(details, message) { warnings.push({ details, message }); } }
  });
  await store.writeConversationUserMessage(SESSION, { messageId: "request-1", text: "Work" });
  owner.subscribeEvents(SESSION, provider, THREAD, { providerKey: "conversation" });
  f.emit = (method, params) => provider.publishNotification({ method, params: { threadId: THREAD, turnId: TURN, ...params } });
  f.compact = () => {
    f.emit("item/started", { item: { id: "compact", type: "contextCompaction" } });
    f.emit("item/completed", { item: { id: "compact", type: "contextCompaction" } });
  };
  f.drain = () => owner.notificationQueue.drain(SESSION);
  f.store = store;
  return f;
}

// Lets the callback's answer and its steer, which notification processing never waits for, settle.
async function settled(f) {
  await f.drain();
  await new Promise(resolve => setImmediate(resolve));
  await f.drain();
}

test("a Codex compaction mid-turn asks afterCompaction once and steers its text into the same turn as a host note", async t => {
  const f = await compactionFixture(t, () => "Re-read the plan before going on.");
  f.compact();
  const steer = await f.steered.promise;
  await settled(f);
  assert.deepEqual(f.calls, [{ conversationId: SESSION, turnId: TURN, trigger: "auto" }]);
  const steers = f.requests.filter(([method]) => method === "turn/steer");
  assert.equal(steers.length, 1);
  assert.equal(steer.threadId, THREAD);
  assert.equal(steer.expectedTurnId, TURN);
  assert.equal(steer.clientUserMessageId, undefined);
  assert.deepEqual(steer.input.map(input => input.text), [hostNoteText("Re-read the plan before going on.")]);

  // Codex echoes the steered note as a user item of the turn: it is the application's note, not the person's message.
  f.emit("item/completed", { item: { id: "note", type: "userMessage", content: steer.input } });
  f.emit("item/completed", { item: { id: "progress", type: "agentMessage", phase: "commentary", text: "Plan re-read." } });
  await settled(f);
  const log = await f.store.readConversationLog(SESSION);
  assert.deepEqual(log.filter(turn => turn.user).map(turn => turn.user.text), ["Work"]);
  // Nor is what follows it a reply to the person: the turn's progress stays progress.
  assert.deepEqual(log.flatMap(turn => (turn.commentary || []).map(message => message.text)), ["Plan re-read."]);
  assert.equal(log.some(turn => turn.assistant), false);
  assert.equal(f.observationFailures.length, 0);
});

test("an empty afterCompaction answer steers nothing into the Codex turn", async t => {
  const f = await compactionFixture(t, async () => "");
  f.compact();
  await settled(f);
  assert.equal(f.calls.length, 1);
  assert.equal(f.requests.some(([method]) => method === "turn/steer"), false);
  assert.deepEqual(f.warnings, []);
});

test("a throwing afterCompaction is logged and leaves the Codex turn untouched", async t => {
  const f = await compactionFixture(t, () => { throw new Error("host down"); });
  const before = structuredClone(f.run);
  f.compact();
  await settled(f);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.requests, []);
  assert.equal(f.warnings.length, 1);
  const [{ details, message }] = f.warnings;
  assert.equal(details.error.message, "host down");
  assert.deepEqual({ ...details, error: undefined }, { error: undefined, conversationId: SESSION, turnId: TURN, trigger: "auto" });
  assert.match(message, /afterCompaction failed/);
  assert.equal(f.run.state, before.state);
  assert.equal(f.run.providerTurnId, TURN);
  assert.equal(f.observationFailures.length, 0);
});
