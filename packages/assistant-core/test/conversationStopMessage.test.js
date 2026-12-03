import assert from "node:assert/strict";
import test from "node:test";
import { createConversationRuntime, createMemoryConversationStorage } from "../src/server/conversation/index.js";
import { stateErrorFields } from "../src/server/conversation/conversationRefusals.js";
import { createAiConnectionResolver } from "../../connectors-catalog/src/server/ai.js";

const configuration = { systemPrompt: "Give concise answers.", integrationId: "assistant" };
const ava = { actor: { id: "ava", displayName: "Ava Moretti" }, surface: "app" };
const ben = { actor: { id: "ben", displayName: "Ben Ito" }, surface: "app" };
const scheduler = { surface: "jobs" };

// A conversation whose model never answers, so its turn works until something stops it. Every context given may
// open it.
async function workingTurn(t, sender, ...others) {
  const allowed = new Set([sender, ...others]);
  const storage = createMemoryConversationStorage();
  const started = Promise.withResolvers();
  const connections = createAiConnectionResolver({
    configuration: { schemaVersion: 1, registrations: {}, integrations: {
      assistant: { provider: "ai", accountMode: "shared", scopes: [], authentication: { method: "none" }, settings: { model: "opencode/mimo-v2.5-free" } }
    } },
    authorize: context => allowed.has(context) ? { applicationId: "test-app", subjectId: "owner" } : null
  });
  const runtime = createConversationRuntime({ storage, connections, authorize: ({ context }) => allowed.has(context),
    fetch: (_url, init) => {
      started.resolve();
      return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
    } });
  let closed = false;
  t.after(() => closed || runtime.close());
  const conversation = await runtime.open({ id: "one", context: sender, configuration });
  const events = [];
  await conversation.subscribe(event => events.push(event));
  const receipt = await conversation.send({ messageId: "book", text: "Book Friday at ten." });
  await started.promise;
  return { runtime, storage, conversation, events, turnId: receipt.turnId, close: async () => { closed = true; await runtime.close(); } };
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
  const f = await workingTurn(t, ava, ben);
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

test("a stop no person made says what stopped it: the application, its time limit, or its shutdown", async t => {
  const byApplication = await workingTurn(t, ava, scheduler);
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
