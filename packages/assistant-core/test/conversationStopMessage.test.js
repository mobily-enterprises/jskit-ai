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

// The time a stop message names: a UTC instant from the stop itself, between `before` and now.
function stoppedAt(time, before) {
  assert.match(time, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u, "The stop names its moment in UTC, for the viewer's own time zone");
  assert.ok(Date.parse(time) >= before && Date.parse(time) <= Date.now(), "It is the stop's own moment");
  return time;
}

test("a person's Stop says who stopped the turn and when, from the Stop's own signed-in person", async t => {
  const f = await workingTurn(t, ava, ben);
  const before = Date.now();
  // Ben stops Ava's turn: the stop names Ben, the person its request was signed in as, never a name it was sent.
  const stopper = await f.runtime.open({ id: "one", context: ben });
  assert.equal((await stopper.cancel({ name: "Someone else" })).stopped, true);
  const snapshot = await f.conversation.read();
  const turn = snapshot.conversationLog[0];
  assert.equal(turn.metadata.runtime.status, "cancelled");
  const [, time] = /^Stopped by Ben Ito at (.+)\.$/u.exec(turn.metadata.runtime.error) || [];
  stoppedAt(time, before);
  const shown = { error: turn.metadata.runtime.error, errorMessageCode: "assistant.conversation.stoppedBy",
    errorMessageParams: { name: "Ben Ito", time } };
  assert.deepEqual({ error: snapshot.error, errorMessageCode: snapshot.errorMessageCode, errorMessageParams: snapshot.errorMessageParams }, shown,
    "The conversation's error names the stop's sentence and its person and time");
  const settled = f.events.find(event => event.type === "settled");
  assert.deepEqual({ error: settled.error, errorMessageCode: settled.errorMessageCode, errorMessageParams: settled.errorMessageParams }, shown,
    "Its settled event says the same");
});

test("a stop no person made says what stopped it: the application, its time limit, or its shutdown", async t => {
  const byApplication = await workingTurn(t, ava, scheduler);
  const before = Date.now();
  await (await byApplication.runtime.open({ id: "one", context: scheduler })).cancel();
  const application = await byApplication.conversation.read();
  const [, time] = /^Stopped by the application at (.+)\.$/u.exec(application.error) || [];
  stoppedAt(time, before);
  assert.deepEqual([application.errorMessageCode, application.errorMessageParams], ["assistant.conversation.stoppedByApplication", { time }]);

  const timeLimit = await workingTurn(t, ava);
  await timeLimit.conversation.cancel(undefined, { timeLimit: true });
  const limited = await timeLimit.conversation.read();
  assert.deepEqual([limited.conversationLog[0].metadata.runtime.error, limited.errorMessageCode],
    ["The conversation request exceeded its time limit.", "assistant.conversation.requestTimedOut"],
    "An application's time limit says so, naming no one");

  const shutdown = await workingTurn(t, ava);
  const closing = Date.now();
  await shutdown.close();
  const error = await shutdown.storage.read("one", async transaction => (await transaction.readTurn(shutdown.turnId)).metadata.runtime.error);
  const [, closedAt] = /^Stopped at (.+), when the application shut down\.$/u.exec(error) || [];
  stoppedAt(closedAt, closing);
  assert.deepEqual(stateErrorFields(error), { errorMessageCode: "assistant.conversation.stoppedOnClose", errorMessageParams: { time: closedAt } });
});

test("a stop's sentence is read back from saved state, and earlier releases' stop texts keep theirs", () => {
  const time = "2026-12-03T09:41:00.000Z";
  assert.deepEqual(stateErrorFields(`Stopped by Kim at Reception at ${time}.`),
    { errorMessageCode: "assistant.conversation.stoppedBy", errorMessageParams: { name: "Kim at Reception", time } });
  assert.deepEqual(stateErrorFields(`Stopped by the application at ${time}.`),
    { errorMessageCode: "assistant.conversation.stoppedByApplication", errorMessageParams: { time } });
  assert.deepEqual(stateErrorFields("Work stopped."), { errorMessageCode: "assistant.conversation.workStopped", errorMessageParams: {} });
  assert.deepEqual(stateErrorFields("Stopped by user."), { errorMessageCode: "assistant.conversation.stoppedByUser", errorMessageParams: {} });
  assert.deepEqual(stateErrorFields("Stopped by Kim at noon."), {}, "Text that only looks like a stop is shown as sent");
});
