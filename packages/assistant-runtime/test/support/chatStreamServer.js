import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import http from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";
import knex from "knex";
import { createSchema } from "json-rest-schema";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createRouter } from "../../../kernel/server/http/lib/router.js";
import { registerRoutes as registerFastifyRoutes } from "../../../kernel/server/http/lib/routeRegistration.js";
import { registerApiErrorHandler } from "../../../kernel/server/http/errorHandling.js";
import transcriptsMigration from "../../migrations/assistant_transcripts_initial.cjs";
import withdrawnDraftColumnMigration from "../../migrations/assistant_transcripts_withdrawn_draft_column.cjs";
import summaryMigration from "../../migrations/assistant_transcripts_summary.cjs";
import claimsMigration from "../../migrations/assistant_turn_requests.cjs";
import leasesMigration from "../../migrations/assistant_turn_leases.cjs";
import { createAssistantActions } from "../../src/server/actions.js";
import { registerRoutes } from "../../src/server/registerRoutes.js";
import { createAssistantConversationRuntime } from "../../src/server/createAssistantRuntime.js";
import { createSqlConversationStorage } from "../../src/server/sqlConversationStorage.js";
import { createChatService } from "../../src/server/services/chatService.js";
import { createTranscriptService } from "../../src/server/services/transcriptService.js";
import { createSurfaceAwareToolCatalog } from "../../src/server/support/createSurfaceAwareToolCatalog.js";
import { NO_PERSON_CONTEXT, createPersonContextPrompt } from "../../src/server/support/personContext.js";
import { NO_TURN_GUARD, createTurnAdmission } from "../../src/server/support/turnGuard.js";
import { createScriptedModel } from "./scriptedModel.js";
import { createTestAssistantStore } from "./assistantStore.js";

const config = Object.freeze({
  surfaceDefinitions: { assistant: { enabled: true, requiresWorkspace: false } },
  assistantSurfaces: { assistant: { settingsSurfaceId: "assistant", configScope: "global" } }
});
const BASE_PATH = "/api/assistant/assistant";
const HEADERS = Object.freeze({ "x-jskit-surface": "assistant", "content-type": "application/json" });

/** A model step that answers `text` and stops. */
async function* answer(text) {
  yield { choices: [{ delta: { content: text }, finish_reason: "stop" }] };
}

/** A model step that calls the tool `name` once with `input`. */
async function* callsTool(name, input) {
  yield { choices: [{ delta: { tool_calls: [{ index: 0, id: `call-${name}`, function: { name, arguments: JSON.stringify(input) } }] } }] };
  yield { choices: [{ delta: {}, finish_reason: "tool_calls" }] };
}

/**
 * An application action the assistant calls as a tool that takes as long as the test says, as an app's AI drafting
 * call took 71 s: it reports when it starts and answers once `finish` resolves, or the test ends. `heardStop` says
 * whether its turn's stop has reached it, which it ignores, as a call already under way may: its turn ends only once
 * it answers. Make it before the server, so a failed test's turn can end before the server closes.
 * @param {import("node:test").TestContext} t
 */
function slowDraftTool(t) {
  const tool = { started: Promise.withResolvers(), finish: Promise.withResolvers(), calls: 0, heardStop: false };
  t.after(() => tool.finish.resolve());
  tool.action = {
    version: 1, kind: "command", channels: ["automation"], surfaces: ["assistant"], permission: { require: "authenticated" },
    id: "drafts.write",
    input: { schema: createSchema({ text: { type: "string", required: true } }), mode: "replace" },
    output: { schema: createSchema({ draftId: { type: "string", required: true } }), mode: "replace" },
    async execute(_input, context) {
      tool.calls += 1;
      context.signal.addEventListener("abort", () => { tool.heardStop = true; }, { once: true });
      tool.started.resolve();
      await tool.finish.promise;
      return { draftId: "143" };
    }
  };
  return tool;
}

async function eventually(check, message, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(5);
  }
  assert.fail(message);
}

const sqliteSnapshots = [];

/**
 * The assistant's SQLite database with the users `userIds` and its tables (migrateAssistantDatabase's, then `more`),
 * serialized: the migrations run once per test file's process for each such pair, and each test opens a copy of the
 * result instead of replaying them.
 * @param {{ userIds?: number[], more?: Array<{ up: (db: import("knex").Knex) => Promise<unknown> }> }} [options]
 * @returns {Promise<Buffer>}
 */
function assistantSqliteSnapshot({ userIds = [1], more = [] } = {}) {
  let entry = sqliteSnapshots.find(candidate => candidate.userIds.join() === userIds.join()
    && candidate.more.length === more.length && candidate.more.every((migration, index) => migration === more[index]));
  if (!entry) {
    entry = { userIds, more, snapshot: (async () => {
      const db = knex({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true, pool: { min: 1, max: 1 } });
      try {
        await db.schema.createTable("users", table => table.bigInteger("id").primary());
        await db("users").insert(userIds.map(id => ({ id })));
        await migrateAssistantDatabase(db, { more });
        const connection = await db.client.acquireConnection();
        try {
          return connection.serialize();
        } finally {
          await db.client.releaseConnection(connection);
        }
      } finally {
        await db.destroy();
      }
    })() };
    sqliteSnapshots.push(entry);
  }
  return entry.snapshot;
}

/**
 * The assistant's tables on a SQLite database of the test's own, with the signed-in user "1" (or the users
 * `userIds`), copied from assistantSqliteSnapshot's: in memory, or in the new file `filename`, which the test removes.
 * Two servers given the same database (assistantServer's `database`) are two copies of the application on it; the
 * test destroys it after them (register its t.after once the servers are made, as t.after hooks run in the order they
 * were added).
 * @param {{ userIds?: number[], more?: Array<{ up: (db: import("knex").Knex) => Promise<unknown> }>, filename?: string }} [options]
 */
async function assistantDatabase({ userIds, more, filename } = {}) {
  const snapshot = await assistantSqliteSnapshot({ userIds, more });
  if (filename) await writeFile(filename, snapshot, { flag: "wx" });
  // better-sqlite3 opens a serialized database given as a Buffer in memory, as a copy of its own.
  return knex({ client: "better-sqlite3", connection: { filename: filename || Buffer.from(snapshot) }, useNullAsDefault: true,
    pool: { min: 1, max: 1 } });
}

/**
 * Runs the migrations of the assistant's tables the chat stream uses on `db`, such as a MySQL or PostgreSQL test
 * database (createPackageTestKnex's), then `more`, the migrations of a fixture's other tables, and answers it.
 * @param {import("knex").Knex} db
 * @param {{ more?: Array<{ up: (db: import("knex").Knex) => Promise<unknown> }> }} [options]
 */
async function migrateAssistantDatabase(db, { more = [] } = {}) {
  for (const migration of [transcriptsMigration, withdrawnDraftColumnMigration, summaryMigration, claimsMigration, leasesMigration,
    ...more]) {
    await migration.up(db);
  }
  return db;
}

/**
 * The database-backed assistant as an application serves it: its SQL rows on SQLite, the conversation runtime over
 * them with a scripted model, and its routes on a listening Fastify server with the signed-in user "1", reached over
 * real HTTP, so a browser that aborts its request closes a real connection. Each model step answers from `steps`
 * (a function of the request's body, its abort signal and the server's `model`). `actions` are application actions
 * the assistant offers as tools on its surface, `assistant`. `turnTimeoutMs` is the app's `assistant.timeoutMs`;
 * `whileAnswering` its surface's `assistantServer.assistant.whileAnswering` ("interrupt" when absent). `database`
 * (assistantDatabase's) is shared with another server, as two copies of the application share theirs; without it the
 * server has a database of its own. `now` is its clock and `turnLease` its turn leases' timing (createChatService's).
 * @param {import("node:test").TestContext} t
 * @param {Array<(body: any, signal: AbortSignal, model: any) => AsyncIterable<any>>} steps
 * @param {{ actions?: object[], turnTimeoutMs?: number, whileAnswering?: string, database?: import("knex").Knex,
 *   now?: () => number, turnLease?: { heartbeatMs?: number, leaseMs?: number, pollMs?: number } }} [options]
 */
async function assistantServer(t, steps, { actions: applicationActions = [], turnTimeoutMs, whileAnswering, database, now, turnLease } = {}) {
  const appConfig = { ...config, ...(turnTimeoutMs ? { assistant: { timeoutMs: turnTimeoutMs } } : {}),
    ...(whileAnswering ? { assistantServer: { assistant: { whileAnswering } } } : {}) };
  const db = database || await assistantDatabase();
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
  if (applicationActions.length) actions.register({ contributorId: "test.application", domain: "test", actions: applicationActions });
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
    if (!database) await db.destroy();
  });

  const chatService = createChatService({
    conversationRuntime, conversationStorage, aiClientFactory, serviceToolCatalog: toolCatalog,
    transcriptService: createTranscriptService(repositories), turnRequests: store.turnRequests,
    assistantConfigService: { resolveSystemPrompt: async () => "Plan the person's training." },
    personContextPrompt: createPersonContextPrompt({ personContext: NO_PERSON_CONTEXT, logger }),
    turnAdmission: createTurnAdmission({ turnGuard: NO_TURN_GUARD, logger }), appConfig, logger,
    turnLeases: store.turnLeases, ...(now ? { now } : {}), ...(turnLease ? { turnLease } : {})
  });
  actions.register({ contributorId: "test.assistant", domain: "assistant", actions: createAssistantActions({ config, chatService, assistantConfigService: {} }) });
  actions.registerContextContributor({ id: "test.actor", contribute: () => ({ actor: { id: "1", displayName: "Ava Moretti" } }) });
  const router = createRouter();
  registerRoutes(router, { config });
  registerApiErrorHandler(app);
  registerFastifyRoutes(app, { routes: router.list(), actions });
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });

  /**
   * One chat stream, read as it comes: `events` fills with its NDJSON events and `heartbeats()` counts its empty
   * lines; `ended` settles with the events once the stream ends (or with the events so far once `signal` aborts it).
   * Each stream has a connection of its own, which `signal` closes, as a browser that leaves closes its connection.
   */
  function stream(body, { signal } = {}) {
    const events = [];
    let heartbeats = 0;
    const ended = new Promise((resolve, reject) => {
      const settle = error => (error && !signal?.aborted ? reject(error) : resolve(events));
      const request = http.request(`${origin}${BASE_PATH}/chat/stream`, { method: "POST", headers: HEADERS, agent: false, signal }, response => {
        let buffered = "";
        response.setEncoding("utf8");
        response.on("data", chunk => {
          buffered += chunk;
          const lines = buffered.split("\n");
          buffered = lines.pop();
          heartbeats += lines.filter(line => !line.trim()).length;
          events.push(...lines.filter(line => line.trim()).map(line => JSON.parse(line)));
        });
        response.on("end", () => settle());
        response.on("error", settle);
        response.on("close", () => settle());
      });
      request.on("error", settle);
      request.end(JSON.stringify(body));
    });
    return { events, heartbeats: () => heartbeats, ended };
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
  // The server's open connections: a stream's closes there once the server has seen its browser leave.
  function connections() {
    return new Promise((resolve, reject) => app.server.getConnections((error, count) => (error ? reject(error) : resolve(count))));
  }
  // The name the model calls an application action by, as the assistant's surface offers it.
  function toolName(actionId) {
    return toolCatalog.resolveToolSet({ actor: { id: "1" }, surface: "assistant" }).tools.find(tool => tool.actionId === actionId).name;
  }
  return { model, stream, stop, conversationOf, connections, toolName, turnRequests: () => db("assistant_turn_requests").orderBy("id"),
    // Each saved turn's error, as the conversation keeps it on the turn's authored message.
    savedTurnErrors: async () => (await db("assistant_messages").where({ role: "user" }).orderBy("id"))
      .map(row => JSON.parse(row.metadata_json || "{}").conversationRuntime?.turnMetadata?.runtime?.error) };
}

export { answer, assistantDatabase, assistantServer, assistantSqliteSnapshot, callsTool, eventually, migrateAssistantDatabase, slowDraftTool };
