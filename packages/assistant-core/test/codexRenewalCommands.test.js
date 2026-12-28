import assert from "node:assert/strict";
import test from "node:test";
import { createCodexAppServerRunOwner } from "../src/server/conversation/codexTurn.js";
import { createCodexRenewalCommands } from "../src/server/conversation/codexRenewalCommands.js";

// The renewal commands a run owner runs for its application: the old thread's handover and the fresh thread's seed.
// The application prepares each command's thread, saved identity and refusals; these tests supply that preparation
// and a Codex app-server provider over a set of threads in one working directory.

const workdir = "/work/project";
const input = { clientMessageId: "renewal-message", operationId: "renew-1", prompt: "Write the handover.", timeoutMs: 10_000 };

function turn(id, status, { clientId = "", text = "" } = {}) {
  return { id, status, items: [
    ...(clientId ? [{ id: `input-${id}`, type: "userMessage", clientId }] : []),
    ...(text ? [{ id: `answer-${id}`, type: "agentMessage", phase: "final_answer", text }] : [])
  ] };
}

// A Codex app-server provider: its threads' turns by thread id, a fresh thread it starts, and what it answers a send.
function codexProvider({ threads = { "old-thread": [] }, started = "new-thread", delivered = { id: "seed-turn", status: "completed" } } = {}) {
  const calls = [];
  const history = new Map(Object.entries(structuredClone(threads)));
  const listeners = new Set();
  return {
    calls,
    listeners,
    async ensureRuntime() { return { runtimeId: "runtime-1" }; },
    async listAppServerThreadsForCwd(request) { return { cwd: request.cwd, threadIds: [...history.keys()] }; },
    async resumeThread(id) { calls.push(["resume", id]); return { id }; },
    async startThread() { calls.push(["start"]); history.set(started, []); return { id: started }; },
    async readThread(id) { calls.push(["read", id]); return { id, cwd: workdir, turns: structuredClone(history.get(id) || []) }; },
    async readThreadStatus(id) { return { id, raw: { cwd: workdir } }; },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async sendTurn(threadId, sent, settings) {
      calls.push(["send", threadId, sent, settings]);
      if (delivered.id) history.get(threadId).push(turn(delivered.id, delivered.status, { clientId: settings.clientUserMessageId, text: "Seeded." }));
      return structuredClone(delivered);
    }
  };
}

// The application's refusals: each is its code, and the identity the command attaches to it.
const errors = {
  create: code => Object.assign(new Error(`The renewal was refused: ${code}.`), { code }),
  withIdentity: (error, identity) => Object.assign(error, { identity })
};

// The application's preparation of one renewal command over that provider.
function renewal(provider, { expectedTurnId = "", resumableThreadId = "" } = {}) {
  const metadata = [];
  const identity = { baseline: null, writes: [],
    async readBaseline() { return this.baseline; },
    async writeBaseline(value) { this.baseline = value; },
    async write(value) { this.writes.push(value); } };
  const settings = async cwd => ({ threadSettings: { cwd }, threadStartSettings: { cwd } });
  return { metadata, identity, context: {
    provider, errors,
    threadPreparation: { provider, settings, workdir, identity, resumableThreadId, expectedThreadId: "old-thread",
      forbiddenThreadId: "old-thread", operationId: input.operationId },
    readExpectedTurnId: threadId => { assert.ok(threadId); return expectedTurnId; },
    async writeMetadata(value) { metadata.push(value); },
    turnSettings: { model: "test-model" }
  } };
}

const sends = provider => provider.calls.filter(([name]) => name === "send");

test("a renewal seed starts a fresh read-only thread, delivers its prompt once and returns the turn's answer", async () => {
  const owner = createCodexAppServerRunOwner({});
  const provider = codexProvider();
  const { context, metadata, identity } = renewal(provider);
  const seeded = await owner.runRenewalSeed({ ...input, outputSchema: { type: "object" } }, context);
  assert.deepEqual(seeded, {
    result: { status: "completed", text: "Seeded.", threadId: "new-thread", turnId: "seed-turn", usage: null },
    reconciled: false, turnId: "seed-turn", threadId: "new-thread", freshThread: true
  });
  assert.deepEqual(identity.writes.map(write => write.threadId), ["new-thread"]);
  assert.deepEqual(metadata, [{ clientMessageId: input.clientMessageId, operationId: input.operationId, threadId: "new-thread" },
    { turnId: "seed-turn" }]);
  assert.deepEqual(sends(provider), [["send", "new-thread", [input.prompt], { model: "test-model",
    sandboxPolicy: { networkAccess: false, type: "readOnly" }, clientUserMessageId: input.clientMessageId,
    outputSchema: { type: "object" } }]]);
  assert.equal(provider.listeners.size, 0, "The seed's watcher unsubscribes");
});

test("a renewal seed whose thread already holds its turn reconciles that turn without sending again", async () => {
  const owner = createCodexAppServerRunOwner({});
  const provider = codexProvider({ threads: { "old-thread": [],
    "new-thread": [turn("seed-turn", "completed", { clientId: input.clientMessageId, text: "Seeded before the restart." })] } });
  const { context, metadata } = renewal(provider, { resumableThreadId: "new-thread" });
  assert.deepEqual(await owner.runRenewalSeed(input, context), {
    result: { status: "completed", text: "Seeded before the restart.", threadId: "new-thread", turnId: "seed-turn", usage: null },
    reconciled: true, turnId: "seed-turn", threadId: "new-thread", freshThread: false
  });
  assert.deepEqual(sends(provider), []);
  assert.deepEqual(metadata, []);
});

test("a renewal seed refuses a missing expected turn, unrelated history and a delivery without its turn identity", async () => {
  const owner = createCodexAppServerRunOwner({});
  const identity = { clientMessageId: input.clientMessageId, operationId: input.operationId, threadId: "new-thread" };

  const missing = codexProvider({ threads: { "old-thread": [], "new-thread": [] } });
  await assert.rejects(owner.runRenewalSeed(input, renewal(missing, { resumableThreadId: "new-thread", expectedTurnId: "lost-turn" }).context),
    { code: "seed_turn_missing", identity: { ...identity, turnId: "lost-turn" } });
  assert.deepEqual(sends(missing), []);

  const unrelated = codexProvider({ threads: { "old-thread": [], "new-thread": [
    turn("other-turn", "completed", { clientId: "another-message", text: "Not this renewal's." }),
    turn("seed-turn", "completed", { clientId: input.clientMessageId, text: "Seeded." })
  ] } });
  await assert.rejects(owner.runRenewalSeed(input, renewal(unrelated, { resumableThreadId: "new-thread" }).context),
    { code: "seed_unrelated_history", identity: { ...identity, turnId: "seed-turn" } });
  assert.deepEqual(sends(unrelated), []);

  const anonymous = codexProvider({ delivered: { status: "inProgress" } });
  const prepared = renewal(anonymous);
  await assert.rejects(owner.runRenewalSeed(input, prepared.context),
    { code: "seed_identity_missing", identity: { ...identity, handoverPromptAccepted: false, turnId: "" } });
  assert.equal(sends(anonymous).length, 1);
  assert.deepEqual(prepared.metadata, [{ clientMessageId: input.clientMessageId, operationId: input.operationId, threadId: "new-thread" }],
    "No turn identity is saved");
  assert.equal(anonymous.listeners.size, 0, "The refused seed's watcher unsubscribes");
});

test("a renewal handover refuses an old thread without its expected turn or without any history, before observing it", async () => {
  const owner = createCodexAppServerRunOwner({});
  const identity = { clientMessageId: input.clientMessageId, operationId: input.operationId, threadId: "old-thread" };

  const missing = codexProvider();
  await assert.rejects(owner.runRenewalHandover("session-1", input, renewal(missing, { expectedTurnId: "lost-turn" }).context),
    { code: "handover_turn_missing", identity: { ...identity, turnId: "lost-turn" } });

  const empty = codexProvider();
  await assert.rejects(owner.runRenewalHandover("session-1", input, renewal(empty).context),
    { code: "handover_history_missing", identity });

  for (const provider of [missing, empty]) {
    assert.deepEqual(provider.calls, [["resume", "old-thread"], ["read", "old-thread"]]);
    assert.equal(provider.listeners.size, 0);
  }
});

// The handover's delivery path writes the run owner's journal: its turn claim, its active and idle run, its message
// ownership, its observation, and the finalizer of the turn it ran. These tests build the renewal commands over that
// journal's operations, each recording what it was asked to write, and over the same Codex provider.
function handoverCommands({ claimed = true } = {}) {
  const journal = [];
  const commands = createCodexRenewalCommands({
    async claimCodexAppServerTurnStart(_runtime, sessionId, clientMessageId, options) {
      journal.push(["claim", sessionId, clientMessageId, options.inputSource]);
      return claimed ? { claimed: true } : { claimed: false };
    },
    codexAppServerNotificationQueue: { async drain(sessionId) { journal.push(["drain", sessionId]); } },
    async completeCodexAppServerTurn(sessionId, threadId, turnId, { status, verifyInactive }) {
      journal.push(["complete", sessionId, threadId, turnId, status, verifyInactive]);
    },
    errorPrefix: "assistant_",
    async markCodexAppServerTurnActive(sessionId, state) { journal.push(["active", sessionId, state]); },
    async markCodexAppServerTurnIdle(sessionId, state) { journal.push(["idle", sessionId, state]); },
    observer: { subscribeEvents(sessionId, _provider, threadId) { journal.push(["observe", sessionId, threadId]); } },
    selection: { codexAppServerSessionObserverOptions: () => ({}),
      rememberManagedSession(sessionId, _options, { threadId }) { journal.push(["remember", sessionId, threadId]); } },
    turnAlreadyRunningError: "A Codex turn is already running.",
    async writeCodexAppServerUserMessageOwnership(_store, sessionId, clientMessageId, { eventKind, owned }) {
      journal.push(["ownership", sessionId, clientMessageId, eventKind, owned]);
    }
  });
  return { commands, journal };
}

const earlierTurn = turn("earlier-turn", "completed", { clientId: "earlier-message", text: "Earlier answer." });
const handoverContext = provider => ({ ...renewal(provider).context, runtime: { store: {} } });

test("a renewal handover delivers its prompt once on the old thread, owns the message and finalizes the turn", async () => {
  const { commands, journal } = handoverCommands();
  const provider = codexProvider({ threads: { "old-thread": [earlierTurn] }, delivered: { id: "handover-turn", status: "completed" } });
  assert.deepEqual(await commands.runCodexAppServerRenewalHandover("session-1", input, handoverContext(provider)), {
    result: { status: "completed", text: "Seeded.", threadId: "old-thread", turnId: "handover-turn", usage: null },
    reconciled: false, turnId: "handover-turn", threadId: "old-thread"
  });
  assert.deepEqual(sends(provider), [["send", "old-thread", [input.prompt], { model: "test-model", clientUserMessageId: input.clientMessageId }]]);
  assert.deepEqual(journal, [
    ["observe", "session-1", "old-thread"], ["remember", "session-1", "old-thread"],
    ["claim", "session-1", input.clientMessageId, "session_renewal_handover"],
    ["active", "session-1", { status: "starting", threadId: "old-thread" }],
    ["ownership", "session-1", input.clientMessageId, "codex-app-server-renewal-handover-owned", true],
    ["active", "session-1", { requireTrackedTurn: true, status: "inProgress", threadId: "old-thread", turnId: "handover-turn" }],
    ["drain", "session-1"],
    ["complete", "session-1", "old-thread", "handover-turn", "completed", false]
  ]);
  assert.equal(provider.listeners.size, 0, "The handover's watcher unsubscribes");
});

test("a renewal handover whose old thread already holds its turn reconciles and finalizes it without sending again", async () => {
  const { commands, journal } = handoverCommands();
  const provider = codexProvider({ threads: { "old-thread": [earlierTurn,
    turn("handover-turn", "completed", { clientId: input.clientMessageId, text: "Handed over before the restart." })] } });
  const { context, metadata } = renewal(provider);
  assert.deepEqual(await commands.runCodexAppServerRenewalHandover("session-1", input, { ...context, runtime: { store: {} } }), {
    result: { status: "completed", text: "Handed over before the restart.", threadId: "old-thread", turnId: "handover-turn", usage: null },
    reconciled: true, turnId: "handover-turn", threadId: "old-thread"
  });
  assert.deepEqual(sends(provider), []);
  assert.deepEqual(metadata, []);
  assert.deepEqual(journal, [["observe", "session-1", "old-thread"], ["remember", "session-1", "old-thread"], ["drain", "session-1"],
    ["complete", "session-1", "old-thread", "handover-turn", "completed", false]]);
});

test("a renewal handover refused its turn claim sends nothing", async () => {
  const { commands, journal } = handoverCommands({ claimed: false });
  const provider = codexProvider({ threads: { "old-thread": [earlierTurn] } });
  assert.deepEqual(await commands.runCodexAppServerRenewalHandover("session-1", input, handoverContext(provider)), {
    response: { code: "assistant_agent_turn_already_running", error: "A Codex turn is already running.", ok: false }
  });
  assert.deepEqual(sends(provider), []);
  assert.deepEqual(journal.at(-1), ["claim", "session-1", input.clientMessageId, "session_renewal_handover"]);
});

test("a renewal handover delivered without its turn identity releases its message, fails its run and saves no turn", async () => {
  const { commands, journal } = handoverCommands();
  const provider = codexProvider({ threads: { "old-thread": [earlierTurn] }, delivered: { status: "inProgress" } });
  const { context, metadata } = renewal(provider);
  const refused = await commands.runCodexAppServerRenewalHandover("session-1", input, { ...context, runtime: { store: {} } })
    .then(() => assert.fail("The handover was accepted without its turn identity."), error => error);
  assert.equal(refused.code, "handover_identity_missing");
  assert.equal(refused.message, "The renewal was refused: handover_identity_missing.");
  assert.deepEqual(refused.identity, { clientMessageId: input.clientMessageId, operationId: input.operationId, threadId: "old-thread", turnId: "" });
  assert.equal(sends(provider).length, 1);
  assert.deepEqual(metadata, [{ clientMessageId: input.clientMessageId, operationId: input.operationId, threadId: "old-thread" }],
    "No turn identity is saved");
  assert.deepEqual(journal.slice(-2), [
    ["ownership", "session-1", input.clientMessageId, "codex-app-server-renewal-handover-released", false],
    ["idle", "session-1", { error: refused.message, status: "failed", threadId: "old-thread", turnId: "" }]
  ]);
  assert.equal(journal.some(([name]) => name === "complete"), false);
  assert.equal(provider.listeners.size, 0, "The refused handover's watcher unsubscribes");
});
