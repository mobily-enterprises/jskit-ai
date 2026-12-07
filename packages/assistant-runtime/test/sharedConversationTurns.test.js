import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import knex from "knex";
import { createSchema } from "json-rest-schema";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import transcriptsMigration from "../migrations/assistant_transcripts_initial.cjs";
import withdrawnDraftColumnMigration from "../migrations/assistant_transcripts_withdrawn_draft_column.cjs";
import summaryMigration from "../migrations/assistant_transcripts_summary.cjs";
import claimsMigration from "../migrations/assistant_turn_requests.cjs";
import leasesMigration from "../migrations/assistant_turn_leases.cjs";
import { createSqlConversationStorage } from "../src/server/sqlConversationStorage.js";
import { createAssistantConversationRuntime } from "../src/server/createAssistantRuntime.js";
import { createTranscriptService } from "../src/server/services/transcriptService.js";
import { createChatService } from "../src/server/services/chatService.js";
import { createSurfaceAwareToolCatalog } from "../src/server/support/createSurfaceAwareToolCatalog.js";
import { NO_PERSON_CONTEXT, createPersonContextPrompt } from "../src/server/support/personContext.js";
import { NO_TURN_GUARD, createTurnAdmission } from "../src/server/support/turnGuard.js";
import { mapAssistantConversationTurns, mapTranscriptEntriesToAssistantState } from "../src/client/support/assistantRuntimeState.js";
import { createScriptedModel } from "./support/scriptedModel.js";
import { createTestAssistantStore } from "./support/assistantStore.js";

// Two people in one conversation of a surface whose workspace shares them: each message is its writer's, the second
// person's message waits for the first one's answer and never stops it, each turn runs as its own sender, anyone in the
// conversation may stop its answer, and the model is told who is speaking. A private surface stays as it was.
const WORKSPACE = { id: "7", slug: "team" };
const AVA = { id: "1", displayName: "Ava Moretti" };
const BEN = { id: "2", displayName: "Ben Okafor" };
// Signed in, but no member of the workspace.
const CARL = { id: "3", displayName: "Carl Lund" };
// A member of another workspace, who may know a conversation's id.
const DANA = { id: "4", displayName: "Dana Reyes", workspace: { id: "8", slug: "elsewhere" } };

async function* answer(text) {
  yield { choices: [{ delta: { content: text }, finish_reason: "stop" }] };
}

async function* callsTool(name, input) {
  yield { choices: [{ delta: { tool_calls: [{ index: 0, id: `call-${name}`, function: { name, arguments: JSON.stringify(input) } }] } }] };
  yield { choices: [{ delta: {}, finish_reason: "tool_calls" }] };
}

async function eventually(check, message) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(5);
  }
  assert.fail(message);
}

async function fixture(t, { shared = true, publish, whileAnswering } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "assistant-shared-"));
  const db = knex({ client: "better-sqlite3", connection: { filename: path.join(directory, "assistant.sqlite") },
    useNullAsDefault: true, pool: { min: 1, max: 1 } });
  const store = await createTestAssistantStore(db);
  await db.schema.createTable("users", table => table.bigInteger("id").primary());
  await db("users").insert([{ id: 1 }, { id: 2 }]);
  await transcriptsMigration.up(db);
  await withdrawnDraftColumnMigration.up(db);
  await summaryMigration.up(db);
  await claimsMigration.up(db);
  await leasesMigration.up(db);
  const appConfig = {
    surfaceDefinitions: { assistant: { enabled: true, requiresWorkspace: true } },
    assistantSurfaces: { assistant: { settingsSurfaceId: "assistant", configScope: "workspace" } },
    assistantServer: { assistant: { conversations: shared ? "shared" : "private", ...(whileAnswering ? { whileAnswering } : {}) } }
  };
  // Each model step answers from `steps`; the test sees each request and whose context resolved its client.
  const steps = [];
  const requests = [];
  const clientsResolvedFor = [];
  const aiClientFactory = { resolveClient(_surfaceId, { context }) {
    clientsResolvedFor.push(context.actor.id);
    return { enabled: true, provider: "test", defaultModel: "fixture-model", model: createScriptedModel((body, signal) => {
      requests.push(body);
      const step = steps.shift();
      assert.ok(step, "Expected a scripted model step.");
      return step(body, signal);
    }, { model: "fixture-model" }) };
  } };
  // An application action the model may call, which records whose context ran it.
  const toolRuns = [];
  const toolGate = { hold: null };
  // The change notices the chat service publishes for the realtime runtime.
  const published = [];
  const actions = createActionCatalogue();
  actions.register({ contributorId: "test.application", domain: "test", actions: [{
    id: "notes.write", version: 1, kind: "command", channels: ["automation"], surfaces: ["assistant"], permission: { require: "authenticated" },
    input: { schema: createSchema({ text: { type: "string", required: true } }), mode: "replace" },
    output: { schema: createSchema({ ok: { type: "boolean", required: true } }), mode: "replace" },
    async execute(_input, context) {
      toolRuns.push(context.actor.id);
      // A test can hold the call, as a slow tool already under way keeps its turn running past a stop.
      await toolGate.hold?.promise;
      return { ok: true };
    }
  }] });
  const toolCatalog = createSurfaceAwareToolCatalog(actions, { appConfig });
  const repositories = { conversationsRepository: store.conversations, messagesRepository: store.messages };
  const conversationStorage = createSqlConversationStorage(repositories);
  const conversationRuntime = createAssistantConversationRuntime({ storage: conversationStorage,
    conversationsRepository: store.conversations, aiClientFactory, toolCatalog, config: appConfig });
  const chat = createChatService({
    conversationRuntime, conversationStorage, aiClientFactory, serviceToolCatalog: toolCatalog,
    transcriptService: createTranscriptService(repositories), turnRequests: store.turnRequests, turnLeases: store.turnLeases,
    assistantConfigService: { resolveSystemPrompt: async () => "" },
    personContextPrompt: createPersonContextPrompt({ personContext: NO_PERSON_CONTEXT, logger: silentLogger }),
    turnAdmission: createTurnAdmission({ turnGuard: NO_TURN_GUARD, logger: silentLogger }),
    workspaceScopeSupport: { resolveWorkspace: context => context.requestMeta.resolvedWorkspaceContext.workspace },
    events: { publish: publish || (event => { published.push(event); }) },
    appConfig, logger: silentLogger
  });
  t.after(async () => {
    await conversationRuntime.close();
    await store.close();
    await db.destroy();
    await rm(directory, { recursive: true, force: true });
  });
  // A member's request carries their membership, as the workspace context contributor resolves it; an outsider's, on a
  // surface that lets people outside the workspace in, carries none.
  const contextOf = actor => ({ actor, requestMeta: { resolvedWorkspaceContext: { workspace: actor.workspace || WORKSPACE,
    ...(actor === CARL ? {} : { membership: { userId: actor.id, roleSid: "member" } }) } } });
  const list = actor => chat.listConversations({}, { context: contextOf(actor), input: { targetSurfaceId: "assistant" } });
  // One person's chat stream: its events, and its result once it ends.
  function send(actor, messageId, text, conversationId = null) {
    const events = [];
    const streamWriter = Object.fromEntries(["sendMeta", "sendAssistantDelta", "sendAssistantMessage", "sendToolCall", "sendToolResult",
      "sendError", "sendDone"].map(name => [name, event => events.push({ name, ...event })]));
    const ended = chat.streamChat({ targetSurfaceId: "assistant", messageId, input: text, ...(conversationId ? { conversationId } : {}) },
      { context: contextOf(actor), streamWriter, input: { targetSurfaceId: "assistant" } });
    return { events, ended };
  }
  const stop = (actor, conversationId) => chat.cancelTurn({ targetSurfaceId: "assistant", conversationId },
    { context: contextOf(actor) });
  const userRows = () => db("assistant_messages").where({ role: "user" }).orderBy("id");
  const messages = (actor, conversationId) => chat.getConversationMessages(conversationId, {},
    { context: contextOf(actor), input: { targetSurfaceId: "assistant" } });
  return { steps, requests, clientsResolvedFor, toolRuns, toolGate, published, send, stop, list, userRows, messages, toolCatalog, contextOf };
}

/** A model step held until the test releases it, which reports when the model has it. */
function heldAnswer(text) {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const step = async function* (_body, signal) {
    started.resolve();
    await Promise.race([release.promise, new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }))]);
    signal.throwIfAborted();
    yield* answer(text);
  };
  return { step, started: started.promise, release: () => release.resolve() };
}

const text = content => typeof content === "string" ? content : content.map(part => part.text || "").join("");
// What a saved turn says stopped it, as everyone who reads the conversation later sees it.
const savedStops = rows => rows.map(row => JSON.parse(row.metadata_json).conversationRuntime.turnMetadata?.runtime)
  .map(runtime => runtime?.stopped ? [runtime.error, runtime.stopped.by, runtime.stopped.name] : null);

// The people's messages a model request carries, without the system's state note before the latest one.
const peoplesMessages = request => request.messages.filter(message => message.role === "user").map(message => text(message.content))
  .filter(content => !content.startsWith("Current state, from the system."));

test("with whileAnswering \"wait\", two people write at once: the second message waits for the first answer, never stops it, and each is its writer's", async t => {
  const f = await fixture(t, { whileAnswering: "wait" });
  f.steps.push(() => answer("Hello Ava."));
  const opening = f.send(AVA, "ava-1", "Plan the offsite.");
  const { conversationId } = await opening.ended;

  const avasTurn = heldAnswer("Ava's long answer.");
  f.steps.push(avasTurn.step, () => answer("Ben's answer."));
  const ava = f.send(AVA, "ava-2", "List the venues.", conversationId);
  await avasTurn.started;
  const ben = f.send(BEN, "ben-1", "Add a budget column.", conversationId);
  // A message's stream starts before its turn runs only when it waits behind another turn (chatService's queue).
  await eventually(() => ben.events.some(event => event.name === "sendMeta"), "Ben's message is accepted, waiting, while Ava's answer runs");
  avasTurn.release();

  assert.equal((await ava.ended).status, "completed", "Ava's answer is never stopped by Ben's message");
  assert.equal(ava.events.find(event => event.name === "sendAssistantMessage").text, "Ava's long answer.");
  assert.equal((await ben.ended).status, "completed", "Ben's message is answered next");
  assert.equal(ben.events.find(event => event.name === "sendAssistantMessage").text, "Ben's answer.");
  assert.deepEqual(f.clientsResolvedFor, ["1", "1", "1", "1", "2", "2"],
    "Each turn's AI client is resolved, by the chat service and by its conversation, in its own sender's context");

  const rows = await f.userRows();
  assert.deepEqual(rows.map(row => [row.client_message_sid, String(row.actor_user_id)]),
    [["ava-1", "1"], ["ava-2", "1"], ["ben-1", "2"]], "Each message's row names the person who wrote it");
  assert.deepEqual(rows.map(row => JSON.parse(row.metadata_json).conversationRuntime.author),
    [{ id: "1", name: "Ava Moretti" }, { id: "1", name: "Ava Moretti" }, { id: "2", name: "Ben Okafor" }],
    "The first message of a new conversation carries its author too");

  // What the model reads on Ben's turn: Ava's finished answer, so his turn ran only once hers had ended, the shared
  // conversation, and who said each message.
  assert.equal(f.requests.length, 3);
  const bensRequest = f.requests.at(-1);
  assert.ok(bensRequest.messages.some(message => message.role === "assistant" && text(message.content) === "Ava's long answer."),
    "Ben's turn reads Ava's whole answer: it waited for her turn to end");
  assert.match(text(bensRequest.messages[0].content), /This conversation is shared: every member of the workspace can read/);
  const spoken = peoplesMessages(bensRequest);
  assert.deepEqual(spoken.map(content => content.split("\n")[0]),
    ['[Message from "Ava Moretti"]', '[Message from "Ava Moretti"]', '[Message from "Ben Okafor"]']);
  assert.match(spoken.at(-1), /Add a budget column\.$/u);

  // Ben reads the conversation, with each message's author; the client marks his own as his.
  const read = await f.messages(BEN, conversationId);
  const restored = mapTranscriptEntriesToAssistantState(read.entries);
  const turns = mapAssistantConversationTurns(restored.messages, [], { readerId: BEN.id });
  assert.deepEqual(turns.map(turn => turn.user && [turn.user.text, turn.user.author]).filter(Boolean), [
    ["Plan the offsite.", { id: "1", name: "Ava Moretti", mine: false }],
    ["List the venues.", { id: "1", name: "Ava Moretti", mine: false }],
    ["Add a budget column.", { id: "2", name: "Ben Okafor", mine: true }]
  ]);
});

test("in a shared conversation anyone stops the running answer, and the stop names who pressed it", async t => {
  const f = await fixture(t);
  const avasTurn = heldAnswer("Never finished.");
  f.steps.push(avasTurn.step);
  const ava = f.send(AVA, "ava-1", "Draft the agenda.");
  await avasTurn.started;
  const { conversationId } = ava.events.find(event => event.name === "sendMeta");
  assert.deepEqual(await f.stop(BEN, conversationId), { conversationId, cancelled: true });
  assert.equal((await ava.ended).status, "aborted");
  const error = ava.events.find(event => event.name === "sendError");
  assert.equal(error.message, "Stopped by Ben Okafor.");
  assert.equal(error.stopped.name, "Ben Okafor");
});

test("each turn's tools run in its own sender's context", async t => {
  const f = await fixture(t);
  const tool = f.toolCatalog.resolveToolSet({ actor: AVA, surface: "assistant" }).tools.find(entry => entry.actionId === "notes.write").name;
  f.steps.push(() => answer("Hello."), () => callsTool(tool, { text: "Budget" }), () => answer("Saved."));
  const { conversationId } = await f.send(AVA, "ava-1", "Hello.").ended;
  assert.equal((await f.send(BEN, "ben-1", "Save a note.", conversationId).ended).status, "completed");
  assert.deepEqual(f.toolRuns, ["2"], "Ben's turn calls the tool as Ben, never as the conversation's starter");
});

test("a private surface keeps each conversation its starter's, and its prompt and messages as they were", async t => {
  const f = await fixture(t, { shared: false });
  const avasTurn = heldAnswer("Private answer.");
  f.steps.push(avasTurn.step);
  const ava = f.send(AVA, "ava-1", "Private question.");
  await avasTurn.started;
  const { conversationId } = ava.events.find(event => event.name === "sendMeta");
  assert.deepEqual(await f.stop(BEN, conversationId), { conversationId, cancelled: false }, "Ben cannot stop Ava's answer");
  await assert.rejects(f.send(BEN, "ben-1", "Let me in.", conversationId).ended, { status: 404 },
    "Ben cannot continue Ava's private conversation");
  avasTurn.release();
  assert.equal((await ava.ended).status, "completed");

  const [request] = f.requests;
  assert.doesNotMatch(text(request.messages[0].content), /This conversation is shared/);
  assert.deepEqual(peoplesMessages(request), ["Private question."], "No speaker line on a private surface");
  const [row] = await f.userRows();
  assert.equal(JSON.parse(row.metadata_json).conversationRuntime.author, undefined, "A private message stores no author");
});

test("someone outside the workspace is told it is not found: no list, read, message or Stop", async t => {
  const f = await fixture(t);
  const avasTurn = heldAnswer("Members only.");
  f.steps.push(avasTurn.step);
  const ava = f.send(AVA, "ava-1", "Our salaries.");
  await avasTurn.started;
  const { conversationId } = ava.events.find(event => event.name === "sendMeta");
  const notFound = { status: 404, code: "workspaces.workspace.notFound" };
  await assert.rejects(f.list(CARL), notFound);
  await assert.rejects(f.messages(CARL, conversationId), notFound);
  await assert.rejects(f.send(CARL, "carl-1", "Show me.", conversationId).ended, notFound);
  await assert.rejects(f.stop(CARL, conversationId), notFound);
  avasTurn.release();
  assert.equal((await ava.ended).status, "completed", "Ava's answer runs on, unstopped");
  assert.deepEqual((await f.list(BEN)).items.map(item => item.id), [conversationId], "A member lists it");
});

test("a shared conversation tells its workspace's members when a message is saved and when its answer ends, by id only", async t => {
  const f = await fixture(t);
  f.steps.push(() => answer("Hello Ava."));
  const { conversationId } = await f.send(AVA, "ava-1", "Plan the offsite.").ended;
  const notice = { type: "entity.changed", source: "assistant", entity: "conversation", operation: "updated",
    entityId: conversationId, actorId: "1", scope: { kind: "workspace", id: "7" },
    realtime: { event: "assistant.conversation.changed", audience: "all_workspace_users",
      payload: { conversationId, surfaceId: "assistant", actorId: "1" } } };
  assert.deepEqual(f.published, [notice, notice], "One notice as Ava's message is saved, one as its answer ends");
  assert.doesNotMatch(JSON.stringify(f.published), /Plan the offsite|Hello Ava/u, "A notice never carries the conversation's text");

  const avasTurn = heldAnswer("Never finished.");
  f.steps.push(avasTurn.step);
  const stopped = f.send(AVA, "ava-2", "Draft the agenda.", conversationId);
  await avasTurn.started;
  await f.stop(BEN, conversationId);
  assert.equal((await stopped.ended).status, "aborted");
  assert.equal(f.published.length, 4, "A stopped answer's end is announced too");
});

test("a private conversation announces nothing, and a notice that fails never fails the turn", async t => {
  const quiet = await fixture(t, { shared: false });
  quiet.steps.push(() => answer("Private answer."));
  await quiet.send(AVA, "ava-1", "Private question.").ended;
  assert.deepEqual(quiet.published, []);

  const failing = await fixture(t, { publish: () => { throw new Error("realtime is down"); } });
  failing.steps.push(() => answer("Still answered."));
  const result = await failing.send(AVA, "ava-1", "Hello.").ended;
  assert.equal(result.status, "completed");
});

// A held answer that is never interrupted would wait for the turn's time limit: fail at once instead.
test("by default a message sent while an answer is written stops it, naming its sender, and is answered with the stopped question in view", { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const paulsTurn = heldAnswer("Port Hedland next week: ...");
  f.steps.push(paulsTurn.step, () => answer("Esperance next week: sunny."));
  const paul = f.send(AVA, "paul-1", "Tell me about Port Hedland next week");
  await paulsTurn.started;
  const { conversationId } = paul.events.find(event => event.name === "sendMeta");
  const jessie = f.send(BEN, "jessie-1", "Actually Esperance", conversationId);

  assert.equal((await paul.ended).status, "aborted", "The answer being written is stopped");
  const stopped = paul.events.find(event => event.name === "sendError");
  assert.equal(stopped.message, "Stopped by Ben Okafor's message.");
  assert.deepEqual([stopped.messageCode, stopped.stopped.by, stopped.stopped.name],
    ["assistant.conversation.stoppedByMessage", "message", "Ben Okafor"]);
  assert.equal((await jessie.ended).status, "completed");
  assert.equal(jessie.events.find(event => event.name === "sendAssistantMessage").text, "Esperance next week: sunny.");
  const spoken = peoplesMessages(f.requests.at(-1));
  assert.ok(spoken.some(content => content.endsWith("Tell me about Port Hedland next week")),
    "The interrupting turn's model reads the stopped question");
  assert.match(spoken.at(-1), /Actually Esperance$/u);
  assert.deepEqual(f.clientsResolvedFor.slice(-2), ["2", "2"], "The interrupting answer runs as its own sender");
});

// A held answer that is never interrupted would wait for the turn's time limit: fail at once instead.
test("by default a person's own follow-up interrupts their running answer on a private surface", { timeout: 15_000 }, async t => {
  const f = await fixture(t, { shared: false });
  const first = heldAnswer("Port Hedland next week: ...");
  f.steps.push(first.step, () => answer("Port Hedland next week, in detail: ..."));
  const ask = f.send(AVA, "ava-1", "Tell me about Port Hedland next week");
  await first.started;
  const { conversationId } = ask.events.find(event => event.name === "sendMeta");
  const detail = f.send(AVA, "ava-2", "IN DETAIL!", conversationId);
  assert.equal((await ask.ended).status, "aborted");
  assert.equal(ask.events.find(event => event.name === "sendError").message, "Stopped by Ava Moretti's message.");
  assert.equal((await detail.ended).status, "completed");
});

test("the saved conversation names who stopped an answer, by Stop or by a new message, for everyone who reads it later", { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const avasTurn = heldAnswer("Never finished.");
  f.steps.push(avasTurn.step);
  const ava = f.send(AVA, "ava-1", "Draft the agenda.");
  await avasTurn.started;
  const { conversationId } = ava.events.find(event => event.name === "sendMeta");
  await f.stop(BEN, conversationId);
  await ava.ended;

  const paulsTurn = heldAnswer("Port Hedland next week: ...");
  f.steps.push(paulsTurn.step, () => answer("Esperance next week: sunny."));
  const paul = f.send(AVA, "ava-2", "Tell me about Port Hedland next week", conversationId);
  await paulsTurn.started;
  await f.send(BEN, "ben-1", "Actually Esperance", conversationId).ended;
  await paul.ended;
  assert.deepEqual(savedStops(await f.userRows()), [
    ["Stopped by Ben Okafor.", "person", "Ben Okafor"],
    ["Stopped by Ben Okafor's message.", "message", "Ben Okafor"],
    null
  ]);
});

test("a message waiting for an interrupted answer to end is never dropped: it is answered, and the next one reads it", { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const tool = f.toolCatalog.resolveToolSet({ actor: AVA, surface: "assistant" }).tools.find(entry => entry.actionId === "notes.write").name;
  f.toolGate.hold = Promise.withResolvers();
  f.steps.push(() => callsTool(tool, { text: "Port Hedland" }), () => answer("Esperance next week."),
    () => answer("Esperance next week, in detail."));
  const paul = f.send(AVA, "paul-1", "Tell me about Port Hedland next week");
  await eventually(() => f.toolRuns.length === 1, "Paul's answer is in a slow tool call");
  const { conversationId } = paul.events.find(event => event.name === "sendMeta");
  const jessie = f.send(BEN, "jessie-1", "Actually Esperance", conversationId);
  await eventually(() => jessie.events.some(event => event.name === "sendMeta"), "Jessie's message waits for Paul's answer to stop");
  const mark = f.send(AVA, "mark-1", "IN DETAIL!", conversationId);
  await eventually(() => mark.events.some(event => event.name === "sendMeta"), "Mark's message waits too");
  f.toolGate.hold.resolve();

  assert.equal((await paul.ended).status, "aborted");
  assert.equal((await jessie.ended).status, "completed", "Jessie's message is answered, never dropped");
  assert.equal((await mark.ended).status, "completed");
  assert.deepEqual((await f.userRows()).map(row => row.client_message_sid), ["paul-1", "jessie-1", "mark-1"]);
  assert.ok(peoplesMessages(f.requests.at(-1)).some(content => content.endsWith("Actually Esperance")),
    "Mark's answer reads Jessie's message");
});

test("a member of another workspace who knows a conversation's id can neither stop, interrupt, continue nor read it", { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const avasTurn = heldAnswer("Members only.");
  f.steps.push(avasTurn.step);
  const ava = f.send(AVA, "ava-1", "Our salaries.");
  await avasTurn.started;
  const { conversationId } = ava.events.find(event => event.name === "sendMeta");
  assert.deepEqual(await f.stop(DANA, conversationId), { conversationId, cancelled: false }, "Another workspace's Stop stops nothing");
  await assert.rejects(f.send(DANA, "dana-1", "Actually tell me", conversationId).ended,
    { status: 404, code: "assistant.runtime.conversation.notFound" }, "Her message neither continues nor interrupts it");
  await assert.rejects(f.messages(DANA, conversationId), { status: 404 });
  avasTurn.release();
  assert.equal((await ava.ended).status, "completed", "Ava's answer runs to its end");
});
