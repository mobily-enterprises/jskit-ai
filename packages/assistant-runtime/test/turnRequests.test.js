import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import knex from "knex";
import migration from "../migrations/assistant_turn_requests.cjs";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createChatService } from "../src/server/services/chatService.js";
import { NO_PERSON_CONTEXT, createPersonContextPrompt } from "../src/server/support/personContext.js";
import { createAssistantConversationRuntime } from "../src/server/createAssistantRuntime.js";
import { NO_TURN_GUARD, createTurnAdmission } from "../src/server/support/turnGuard.js";
import { createSqlConversationStorage } from "../src/server/sqlConversationStorage.js";
import { createMemoryAssistantRows } from "./support/memoryAssistantRows.js";
import { createMemoryTurnLeases } from "./support/memoryTurnLeases.js";
import { createScriptedModel } from "./support/scriptedModel.js";
import { createTestAssistantStore } from "./support/assistantStore.js";

async function database(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "assistant-requests-"));
  const connections = [];
  const stores = [];
  // Two connections in one process: a connection that waited for SQLite's lock would block the event loop the lock's
  // holder needs to commit, so each finds the database busy at once, and its write's transaction runs again.
  const connect = () => {
    const db = knex({
      client: "better-sqlite3",
      connection: { filename: path.join(dir, "requests.db") },
      useNullAsDefault: true,
      pool: {
        afterCreate(connection, done) {
          connection.pragma("busy_timeout = 0");
          done(null, connection);
        }
      }
    });
    connections.push(db);
    return db;
  };
  t.after(async () => {
    for (const store of stores) await store.close();
    for (const db of connections) await db.destroy();
    await rm(dir, { recursive: true, force: true });
  });
  // The turn requests repository on a connection, as AssistantStoreFeature builds it.
  const createRepository = async (connection) => {
    const store = await createTestAssistantStore(connection);
    stores.push(store);
    return store.turnRequests;
  };
  const db = connect();
  await db.schema.createTable("users", table => table.bigInteger("id").primary());
  await db("users").insert([{ id: 1 }, { id: 2 }]);
  await migration.up(db);
  return { db, connect, createRepository };
}

const scope = { actorUserId: "1", surfaceId: "assistant", workspaceId: null };
const request = { messageId: "message-1", input: "Do this once." };

test("migration preserves existing claims and database uniqueness arbitrates independent connections", async t => {
  const { db, connect, createRepository } = await database(t);
  const first = await createRepository(db);
  const second = await createRepository(connect());
  const claims = await Promise.all([first.claim(scope, request), second.claim(scope, request)]);
  assert.equal(claims.filter(claim => claim.acquired).length, 1);
  assert.equal((await db("assistant_turn_requests")).length, 1);
  await migration.up(db);
  assert.equal((await db("assistant_turn_requests")).length, 1);
  assert.equal((await second.claim({ ...scope, actorUserId: "2" }, request)).acquired, true);
  assert.equal((await second.claim({ ...scope, workspaceId: "10" }, request)).acquired, true);
  assert.equal((await second.claim({ ...scope, surfaceId: "other" }, request)).acquired, true);
  await migration.down(db);
  assert.equal(await db.schema.hasTable("assistant_turn_requests"), false);
  assert.equal((await db("users")).length, 2);
});

// Its conversation's rows are in memory, so are its turn leases: `turnLeases` is the one services share, as servers
// share their database.
function service(repository, { provider, transcript = [], turnLeases = createMemoryTurnLeases() } = {}) {
  const dependencies = {
    turnRequests: repository,
    turnLeases,
    aiClientFactory: { resolveClient: () => ({ enabled: true, provider: "test", defaultModel: "test",
      model: provider && createScriptedModel(body => provider({ messages: body.messages }), { model: "test" }) }) },
    transcriptService: {
      async createConversationForTurn() { return { conversation: { id: "100" } }; },
      async completeConversation() {}
    },
    serviceToolCatalog: { resolveToolSet: () => ({ tools: [], limits: { maxToolArgumentBytes: 64 * 1024 } }),
      toOpenAiToolSchema: tool => ({ type: "function", function: tool }) },
    assistantConfigService: { resolveSystemPrompt: async () => "Answer." },
    personContextPrompt: createPersonContextPrompt({ personContext: NO_PERSON_CONTEXT, logger: silentLogger }),
    appConfig: {
      surfaceDefinitions: { assistant: { id: "assistant", enabled: true, requiresWorkspace: false, accessPolicyId: "public" } },
      assistantSurfaces: { assistant: { settingsSurfaceId: "assistant", configScope: "global" } }
    }
  };
  const rows = createMemoryAssistantRows({ id: "100", messages: transcript });
  const conversationStorage = createSqlConversationStorage(rows);
  const conversationRuntime = createAssistantConversationRuntime({
    storage: conversationStorage, conversationsRepository: rows.conversationsRepository,
    aiClientFactory: dependencies.aiClientFactory, toolCatalog: dependencies.serviceToolCatalog
  });
  return createChatService({ ...dependencies, conversationRuntime, conversationStorage,
    turnAdmission: createTurnAdmission({ turnGuard: NO_TURN_GUARD, logger: silentLogger }) });
}

function run(chat, input = request, { events = [], disconnectAfterCompletion = false } = {}) {
  const streamWriter = Object.fromEntries(["sendMeta", "sendAssistantDelta", "sendAssistantMessage", "sendToolCall", "sendToolResult", "sendError", "sendDone"]
    .map(method => [method, event => {
      if (disconnectAfterCompletion && method === "sendDone") throw new Error("Response lost.");
      events.push({ method, event });
    }]));
  return chat.streamChat({ targetSurfaceId: "assistant", ...input }, { context: { actor: { id: "1" } }, streamWriter });
}

test("concurrent submissions, lost completion responses and a fresh service replay one provider execution", async t => {
  const { db, connect, createRepository } = await database(t);
  const waiting = Promise.withResolvers();
  const started = Promise.withResolvers();
  let calls = 0;
  const transcript = [];
  const provider = async function* () {
    calls++;
    started.resolve();
    await waiting.promise;
    yield { choices: [{ delta: { content: "Completed once." } }] };
    yield { choices: [{ delta: {}, finish_reason: "stop" }] };
  };
  const turnLeases = createMemoryTurnLeases();
  const first = service(await createRepository(db), { provider, transcript, turnLeases });
  const pending = run(first, request, { disconnectAfterCompletion: true });
  const failedResponse = assert.rejects(pending, /Response lost/);
  await started.promise;
  const second = service(await createRepository(connect()), { provider, transcript, turnLeases });
  const inFlight = [];
  assert.equal((await run(second, request, { events: inFlight })).status, "unconfirmed");
  assert.equal(inFlight.find(item => item.method === "sendMeta").event.conversationId, "100");
  assert.equal(calls, 1);
  waiting.resolve();
  await failedResponse;
  const replay = [];
  const restarted = service(await createRepository(connect()), { provider: () => { throw new Error("Replay must not invoke the provider."); },
    turnLeases });
  assert.equal((await run(restarted, request, { events: replay })).status, "completed");
  assert.equal(replay.find(item => item.method === "sendAssistantMessage").event.text, "Completed once.");
  assert.equal(calls, 1);
  assert.deepEqual(transcript.map(message => message.role), ["user", "assistant"]);
  await assert.rejects(run(restarted, { ...request, input: "Different request" }), /different request/);
});

test("an interrupted claim is never stolen after restart, and provider failures replay without executing again", async t => {
  const { db, connect, createRepository } = await database(t);
  const repository = await createRepository(db);
  await repository.claim(scope, { ...request, conversationId: null, integrationId: "" });
  let calls = 0;
  const chat = service(await createRepository(connect()), { provider: () => { calls++; throw new Error("Provider failed."); } });
  const unconfirmed = [];
  assert.equal((await run(chat, request, { events: unconfirmed })).status, "unconfirmed");
  assert.equal(unconfirmed.find(item => item.method === "sendError").event.messageCode, "assistant.runtime.request.unconfirmed");
  assert.equal(calls, 0);
  const failure = { ...request, messageId: "failing-message" };
  assert.equal((await run(chat, failure)).status, "failed");
  const replay = [];
  assert.equal((await run(chat, failure, { events: replay })).status, "failed");
  assert.equal(calls, 1);
  assert.match(replay.find(item => item.method === "sendError").event.message, /Provider failed/);
  await assert.rejects(run(chat, { ...request, messageId: "x".repeat(129) }), error => {
    assert.equal(error.message, "Validation failed.");
    assert.equal(error.code, "validation_failed");
    assert.deepEqual(error.details, {
      fieldErrors: { messageId: "messageId is required and must be at most 128 characters." },
      fieldErrorCodes: { messageId: { code: "assistant.runtime.request.messageIdInvalid", params: {} } }
    });
    return true;
  });
  assert.equal(calls, 1);
});
