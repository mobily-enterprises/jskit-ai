import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";
import knex from "knex";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createRouter } from "../../kernel/server/http/lib/router.js";
import { registerRoutes as registerFastifyRoutes } from "../../kernel/server/http/lib/routeRegistration.js";
import { registerApiErrorHandler } from "../../kernel/server/http/errorHandling.js";
import transcriptsMigration from "../migrations/assistant_transcripts_initial.cjs";
import summaryMigration from "../migrations/assistant_transcripts_summary.cjs";
import claimsMigration from "../migrations/assistant_turn_requests.cjs";
import { createAssistantActions } from "../src/server/actions.js";
import { registerRoutes } from "../src/server/registerRoutes.js";
import { createAssistantConversationRuntime } from "../src/server/createAssistantRuntime.js";
import { createSqlConversationStorage } from "../src/server/sqlConversationStorage.js";
import { createChatService } from "../src/server/services/chatService.js";
import { createTranscriptService } from "../src/server/services/transcriptService.js";
import { createSurfaceAwareToolCatalog } from "../src/server/support/createSurfaceAwareToolCatalog.js";
import { NO_PERSON_CONTEXT, createPersonContextPrompt } from "../src/server/support/personContext.js";
import { NO_TURN_GUARD, createTurnAdmission } from "../src/server/support/turnGuard.js";
import { createScriptedModel } from "./support/scriptedModel.js";
import { createTestAssistantStore } from "./support/assistantStore.js";

const config = Object.freeze({
  surfaceDefinitions: { assistant: { enabled: true, requiresWorkspace: false } },
  assistantSurfaces: { assistant: { settingsSurfaceId: "assistant", configScope: "global" } }
});
const BASE_PATH = "/api/assistant/assistant";
const HEADERS = Object.freeze({ "x-jskit-surface": "assistant", "content-type": "application/json" });

async function* answer(text) {
  yield { choices: [{ delta: { content: text }, finish_reason: "stop" }] };
}

// A step that streams a few words, then runs until the engine aborts its model request, as a long turn does, or
// the test ends. The server's model hears when it starts and when its request is aborted.
async function* runsUntilStopped(_body, signal, model) {
  model.started.resolve();
  signal.addEventListener("abort", () => model.stopped.resolve(), { once: true });
  yield { choices: [{ delta: { content: "Looking at your week" } }] };
  const ends = AbortSignal.any([signal, model.ending.signal]);
  await new Promise((_resolve, reject) => {
    if (ends.aborted) reject(ends.reason);
    else ends.addEventListener("abort", () => reject(ends.reason), { once: true });
  });
}

async function eventually(check, message, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(5);
  }
  assert.fail(message);
}

// The database-backed assistant as an application serves it: its SQL rows on SQLite, the conversation runtime over
// them with a scripted model, and its routes on a listening Fastify server with the signed-in user "1", reached over
// real HTTP, so a browser that aborts its request closes a real connection. Each model step answers from `steps`.
async function assistantServer(t, steps) {
  const db = knex({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true, pool: { min: 1, max: 1 } });
  const store = await createTestAssistantStore(db);
  const app = Fastify();
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const model = { requests: [], started: Promise.withResolvers(), stopped: Promise.withResolvers(), ending: new AbortController() };
  const repositories = { conversationsRepository: store.conversations, messagesRepository: store.messages };
  const aiClientFactory = { resolveClient() {
    return { enabled: true, provider: "test", defaultModel: "fixture-model", model: createScriptedModel((body, signal) => {
      model.requests.push(body);
      const step = steps.shift();
      assert.ok(step, "Expected a scripted model step.");
      return step(body, signal, model);
    }, { model: "fixture-model" }) };
  } };
  const actions = createActionCatalogue();
  const toolCatalog = createSurfaceAwareToolCatalog(actions, { appConfig: config });
  const conversationStorage = createSqlConversationStorage(repositories);
  const conversationRuntime = createAssistantConversationRuntime({ storage: conversationStorage,
    conversationsRepository: store.conversations, aiClientFactory, toolCatalog });
  // A turn a failed test left running ends with the test.
  t.after(async () => {
    model.ending.abort();
    await conversationRuntime.close();
    await app.close();
    await store.close();
    await db.destroy();
  });
  await db.schema.createTable("users", table => table.bigInteger("id").primary());
  await db("users").insert([{ id: 1 }]);
  await transcriptsMigration.up(db);
  await summaryMigration.up(db);
  await claimsMigration.up(db);

  const chatService = createChatService({
    conversationRuntime, conversationStorage, aiClientFactory, serviceToolCatalog: toolCatalog,
    transcriptService: createTranscriptService(repositories), turnRequests: store.turnRequests,
    assistantConfigService: { resolveSystemPrompt: async () => "Plan the person's training." },
    personContextPrompt: createPersonContextPrompt({ personContext: NO_PERSON_CONTEXT, logger }),
    turnAdmission: createTurnAdmission({ turnGuard: NO_TURN_GUARD, logger }), appConfig: config, logger
  });
  actions.register({ contributorId: "test.assistant", domain: "assistant", actions: createAssistantActions({ config, chatService, assistantConfigService: {} }) });
  actions.registerContextContributor({ id: "test.actor", contribute: () => ({ actor: { id: "1" } }) });
  const router = createRouter();
  registerRoutes(router, { config });
  registerApiErrorHandler(app);
  registerFastifyRoutes(app, { routes: router.list(), actions });
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });

  /**
   * One chat stream, read as it comes: `events` fills with its NDJSON events, `ended` settles with them once the
   * stream ends (or with the events so far once `signal` aborts it).
   */
  function stream(body, { signal } = {}) {
    const events = [];
    const ended = (async () => {
      try {
        const response = await fetch(`${origin}${BASE_PATH}/chat/stream`, { method: "POST", headers: HEADERS, body: JSON.stringify(body), signal });
        const decoder = new TextDecoder();
        let buffered = "";
        for await (const chunk of response.body) {
          buffered += decoder.decode(chunk, { stream: true });
          const lines = buffered.split("\n");
          buffered = lines.pop();
          events.push(...lines.filter(line => line.trim()).map(line => JSON.parse(line)));
        }
      } catch (error) {
        if (error?.name !== "AbortError") throw error;
      }
      return events;
    })();
    return { events, ended };
  }
  async function stop(conversationId) {
    const response = await fetch(`${origin}${BASE_PATH}/conversations/${encodeURIComponent(conversationId)}/cancel`,
      { method: "POST", headers: { "x-jskit-surface": "assistant" } });
    return { status: response.status, body: await response.json() };
  }
  // The conversation a stream names in its first event.
  async function conversationOf(opened) {
    await eventually(() => opened.events.some(event => event.type === "meta"), "The stream names its conversation first");
    return opened.events.find(event => event.type === "meta").conversationId;
  }
  return { model, stream, stop, conversationOf, turnRequests: () => db("assistant_turn_requests").orderBy("id") };
}

test("a browser that leaves a chat stream stops its turn on the server", async t => {
  const f = await assistantServer(t, [runsUntilStopped]);
  const leaving = new AbortController();
  const first = f.stream({ messageId: "first", input: "Plan my week" }, { signal: leaving.signal });
  await f.model.started.promise;
  await f.conversationOf(first);
  leaving.abort();
  await first.ended;
  const stopped = await Promise.race([f.model.stopped.promise.then(() => true), delay(2000).then(() => false)]);
  assert.equal(stopped, true, "The connection closing stops the turn's model request");
  await eventually(async () => (await f.turnRequests())[0]?.status === "aborted", "The turn is saved as stopped");
});

test("Stop asks the server to stop the turn while its stream stays open, and the stream ends as stopped", async t => {
  const f = await assistantServer(t, [runsUntilStopped]);
  const first = f.stream({ messageId: "first", input: "Plan my week" });
  await f.model.started.promise;
  const conversationId = await f.conversationOf(first);

  const stopped = await f.stop(conversationId);
  assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
  assert.deepEqual(stopped.body, { conversationId: String(conversationId), cancelled: true });
  const events = await first.ended;
  assert.deepEqual(events.filter(event => ["error", "done"].includes(event.type)).map(event => event.code || event.status),
    ["assistant_stream_aborted", "aborted"], "The open stream ends on its own as stopped");
  assert.deepEqual((await f.turnRequests()).map(row => row.status), ["aborted"]);
});

test("a message sent while its conversation's turn runs waits for that turn to end, then is answered", async t => {
  const f = await assistantServer(t, [runsUntilStopped, () => answer("Rest on Sunday.")]);
  const first = f.stream({ messageId: "first", input: "Plan my week" });
  await f.model.started.promise;
  const conversationId = await f.conversationOf(first);

  // Another tab, or a Stop the server has not finished, sends the next message while the turn still runs.
  const second = f.stream({ messageId: "second", conversationId, input: "And Sunday?" });
  await delay(100);
  assert.deepEqual(second.events, [], "The second message waits for the running turn, unrefused");
  assert.equal(f.model.requests.length, 1, "The model hears nothing of it yet");

  assert.equal((await f.stop(conversationId)).body.cancelled, true);
  await first.ended;
  const events = await second.ended;
  assert.equal(events.at(-1).type, "done");
  assert.equal(events.at(-1).status, "completed", JSON.stringify(events));
  assert.equal(events.filter(event => event.type === "assistant_message").at(-1).text, "Rest on Sunday.");
  assert.equal(events.some(event => event.type === "error"), false, JSON.stringify(events));
});
