import assert from "node:assert/strict";
import test from "node:test";
import { createConversationRuntime, createMemoryConversationStorage } from "../src/server/conversation/index.js";
import { conversationStop, stateErrorFields } from "../src/server/conversation/conversationRefusals.js";
import { createAiConnectionResolver } from "../../connectors-catalog/src/server/ai.js";

const configuration = { systemPrompt: "Give concise answers.", integrationId: "assistant" };
const ava = { actor: { id: "ava", displayName: "Ava Moretti" }, surface: "app" };
const ben = { actor: { id: "ben", displayName: "Ben Ito" }, surface: "app" };
const scheduler = { surface: "jobs" };

// A conversation whose model never answers, so its turn works until something stops it. Every context given may
// open it.
async function workingTurn(t, sender, others = [], { limits } = {}) {
  const allowed = new Set([sender, ...others]);
  const reasons = [];
  const storage = createMemoryConversationStorage();
  const started = Promise.withResolvers();
  const connections = createAiConnectionResolver({
    configuration: { schemaVersion: 1, registrations: {}, integrations: {
      assistant: { provider: "ai", accountMode: "shared", scopes: [], authentication: { method: "none" }, settings: { model: "opencode/mimo-v2.5-free" } }
    } },
    authorize: context => allowed.has(context) ? { applicationId: "test-app", subjectId: "owner" } : null
  });
  const runtime = createConversationRuntime({ storage, connections, authorize: ({ context }) => allowed.has(context), ...(limits ? { limits } : {}),
    fetch: (_url, init) => {
      started.resolve();
      return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => {
        reasons.push(init.signal.reason);
        reject(init.signal.reason);
      }, { once: true }));
    } });
  let closed = false;
  t.after(() => closed || runtime.close());
  const conversation = await runtime.open({ id: "one", context: sender, configuration });
  const events = [];
  await conversation.subscribe(event => events.push(event));
  const receipt = await conversation.send({ messageId: "book", text: "Book Friday at ten." });
  await started.promise;
  return { runtime, storage, conversation, events, reasons, turnId: receipt.turnId, close: async () => { closed = true; await runtime.close(); } };
}

// A stop's moment: a UTC instant from the stop itself, between `before` and now, carried as a field for a client to
// show in its viewer's time zone. No sentence holds it.
function stoppedAt(at, before) {
  assert.match(at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u);
  assert.ok(Date.parse(at) >= before && Date.parse(at) <= Date.now(), "It is the stop's own moment");
  return at;
}

const shown = state => ({ error: state.error, errorMessageCode: state.errorMessageCode, errorMessageParams: state.errorMessageParams,
  stopped: state.stopped });

test("a person's Stop says who stopped the turn, and carries who and when as fields, from the Stop's own signed-in person", async t => {
  const f = await workingTurn(t, ava, [ben]);
  const before = Date.now();
  // Ben stops Ava's turn: the stop names Ben, the person its request was signed in as, never a name it was sent.
  const stopper = await f.runtime.open({ id: "one", context: ben });
  assert.equal((await stopper.cancel({ name: "Someone else" })).stopped, true);
  const snapshot = await f.conversation.read();
  const turn = snapshot.conversationLog[0];
  assert.equal(turn.metadata.runtime.status, "cancelled");
  const at = stoppedAt(turn.metadata.runtime.stopped?.at, before);
  const expected = { error: "Stopped by Ben Ito.", errorMessageCode: "assistant.conversation.stoppedBy", errorMessageParams: { name: "Ben Ito" },
    stopped: { by: "person", name: "Ben Ito", at } };
  assert.deepEqual({ error: turn.metadata.runtime.error, stopped: turn.metadata.runtime.stopped }, { error: expected.error, stopped: expected.stopped },
    "The turn keeps the sentence, with no time in it, and the stop's fields");
  assert.deepEqual(shown(snapshot), expected, "The conversation's error names the stop's sentence, its person and the stop");
  assert.deepEqual(shown(f.events.find(event => event.type === "settled")), expected, "Its settled event says the same");
});

test("a person named like the application is still a person: who stopped a turn is a field, never read from its sentence", async t => {
  const named = { actor: { id: "kim", displayName: "the application" }, surface: "app" };
  const f = await workingTurn(t, named);
  await f.conversation.cancel();
  const snapshot = await f.conversation.read();
  assert.deepEqual([snapshot.error, snapshot.errorMessageCode, snapshot.stopped.by, snapshot.stopped.name],
    ["Stopped by the application.", "assistant.conversation.stoppedBy", "person", "the application"]);
});

test("a person with no display name is someone: no email or id is ever shown to the others who see the conversation", async t => {
  const unnamed = { actor: { id: "user-7", email: "kim@example.test" }, surface: "app" };
  const f = await workingTurn(t, unnamed);
  await f.conversation.cancel();
  const snapshot = await f.conversation.read();
  assert.deepEqual([snapshot.error, snapshot.errorMessageCode, snapshot.stopped.by, snapshot.stopped.name],
    ["Stopped by someone.", "assistant.conversation.stoppedBySomeone", "person", undefined]);
  const saved = JSON.stringify(snapshot);
  assert.equal(saved.includes("kim@example.test") || saved.includes("user-7"), false, "Neither the email nor the id is shown");
});

test("the application's time limit ends the turn with the time limit's stop, which its engine hears", async t => {
  const timeoutMs = 10_000;
  const setTimer = globalThis.setTimeout;
  let deadline = null;
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    if (deadline || delay !== timeoutMs) return setTimer(callback, delay, ...args);
    deadline = () => callback(...args);
    return setTimer(() => {}, 0);
  });
  const f = await workingTurn(t, ava, [], { limits: { timeoutMs } });
  deadline();
  await f.conversation.wait();
  // The engine's call ends with the time limit's stop, never a plain error an engine would read as its sender's Stop.
  assert.deepEqual([f.reasons[0]?.message, f.reasons[0]?.stopped?.by], ["The conversation request exceeded its time limit.", "timeLimit"]);
  const runtime = (await f.conversation.read()).conversationLog[0].metadata.runtime;
  assert.deepEqual([runtime.error, runtime.stopped?.by], ["The conversation request exceeded its time limit.", "timeLimit"]);
});

test("a stop no person made says what stopped it: the application, its time limit, or its shutdown", async t => {
  const byApplication = await workingTurn(t, ava, [scheduler]);
  const before = Date.now();
  await (await byApplication.runtime.open({ id: "one", context: scheduler })).cancel();
  const application = await byApplication.conversation.read();
  assert.deepEqual(shown(application), { error: "Stopped by the application.", errorMessageCode: "assistant.conversation.stoppedByApplication",
    errorMessageParams: {}, stopped: { by: "application", at: stoppedAt(application.stopped?.at, before) } });

  const timeLimit = await workingTurn(t, ava);
  await timeLimit.conversation.cancel(undefined, { timeLimit: true });
  const limited = await timeLimit.conversation.read();
  assert.deepEqual([limited.error, limited.errorMessageCode, limited.stopped?.by],
    ["The conversation request exceeded its time limit.", "assistant.conversation.requestTimedOut", "timeLimit"],
    "An application's time limit says so, naming no one");

  const shutdown = await workingTurn(t, ava);
  const closing = Date.now();
  await shutdown.close();
  const runtime = await shutdown.storage.read("one", async transaction => (await transaction.readTurn(shutdown.turnId)).metadata.runtime);
  assert.deepEqual({ error: runtime.error, stopped: runtime.stopped },
    { error: "Stopped when the application shut down.", stopped: { by: "shutdown", at: stoppedAt(runtime.stopped?.at, closing) } });
});

test("saved stop texts of earlier releases keep their codes, and a sentence alone is never read for who stopped a turn", () => {
  assert.deepEqual(stateErrorFields("Work stopped."), { errorMessageCode: "assistant.conversation.workStopped", errorMessageParams: {} });
  assert.deepEqual(stateErrorFields("Stopped by user."), { errorMessageCode: "assistant.conversation.stoppedByUser", errorMessageParams: {} });
  assert.deepEqual(stateErrorFields("Stopped by Kim at Reception at 2026-12-03T09:41:00.000Z."), {});
  assert.deepEqual(stateErrorFields("Stopped by Ava Moretti."), {});
});

test("a new message that stops an answer names its sender, or no one, and its fields say a message stopped it", () => {
  const named = conversationStop({ actor: { id: "2", displayName: "Ben Okafor" } }, { byMessage: true });
  assert.deepEqual([named.message, named.messageCode, named.messageParams, named.stopped.by, named.stopped.name],
    ["Stopped by Ben Okafor's message.", "assistant.conversation.stoppedByMessage", { name: "Ben Okafor" }, "message", "Ben Okafor"]);
  const unnamed = conversationStop({ actor: { id: "3", email: "kim@example.test" } }, { byMessage: true });
  assert.deepEqual([unnamed.message, unnamed.messageCode, unnamed.stopped.by, unnamed.stopped.name],
    ["Stopped by a new message.", "assistant.conversation.stoppedBySomeoneMessage", "message", undefined]);
  assert.deepEqual(stateErrorFields(named.message, named.stopped),
    { errorMessageCode: "assistant.conversation.stoppedByMessage", errorMessageParams: { name: "Ben Okafor" }, stopped: named.stopped },
    "A saved turn stopped by a message reads back with its code and who");
});

test("the server's own stop, made for another person, is what a stopped turn records; a stop it did not make is refused", async t => {
  const f = await workingTurn(t, ava);
  const forged = { message: "Stopped by Ben Ito's message.", stopped: { by: "message", name: "Someone else", at: new Date().toISOString() } };
  await assert.rejects(f.conversation.cancel(undefined, { stop: forged }), { name: "TypeError" });
  const interruption = conversationStop(ben, { byMessage: true });
  assert.equal((await f.conversation.cancel(undefined, { stop: interruption })).stopped, true);
  const turn = (await f.conversation.read()).conversationLog[0];
  assert.deepEqual([turn.metadata.runtime.error, turn.metadata.runtime.stopped], [interruption.message, interruption.stopped],
    "The turn Ava's handle stopped names Ben's message, not Ava");
});
