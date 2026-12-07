import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import knex from "knex";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import transcriptsMigration from "../../migrations/assistant_transcripts_initial.cjs";
import withdrawnDraftColumnMigration from "../../migrations/assistant_transcripts_withdrawn_draft_column.cjs";
import summaryMigration from "../../migrations/assistant_transcripts_summary.cjs";
import claimsMigration from "../../migrations/assistant_turn_requests.cjs";
import leasesMigration from "../../migrations/assistant_turn_leases.cjs";
import memoriesMigration from "../../migrations/assistant_memories.cjs";
import { createAssistantMemoryActions } from "../../src/server/assistantMemoryActions.js";
import { createAssistantConversationRuntime } from "../../src/server/createAssistantRuntime.js";
import { createSqlConversationStorage } from "../../src/server/sqlConversationStorage.js";
import { createAssistantMemories } from "../../src/server/services/assistantMemoryService.js";
import { createChatService } from "../../src/server/services/chatService.js";
import { createTranscriptService } from "../../src/server/services/transcriptService.js";
import { createAssistantMemoryPrompt } from "../../src/server/support/assistantMemoryPrompt.js";
import { assistantMemorySurfaces } from "../../src/server/support/assistantMemoryConfig.js";
import { createSurfaceAwareToolCatalog } from "../../src/server/support/createSurfaceAwareToolCatalog.js";
import { NO_PERSON_CONTEXT, createPersonContextPrompt } from "../../src/server/support/personContext.js";
import { NO_TURN_GUARD, createTurnAdmission } from "../../src/server/support/turnGuard.js";
import { createScriptedModel } from "./scriptedModel.js";
import { createTestAssistantStore } from "./assistantStore.js";

// Two workspaces, and the people in them. Ava and Ben are members of "team"; Carl is signed in and let into "team" by a
// surface that does not require membership, but is no member; Dana is a member of "elsewhere" only.
const TEAM = Object.freeze({ id: "7", slug: "team" });
const ELSEWHERE = Object.freeze({ id: "8", slug: "elsewhere" });
const AVA = Object.freeze({ id: "1", displayName: "Ava Moretti" });
const BEN = Object.freeze({ id: "2", displayName: "Ben Okafor" });
const CARL = Object.freeze({ id: "3", displayName: "Carl Lund" });
const DANA = Object.freeze({ id: "4", displayName: "Dana Reyes" });
const MEMBERS = Object.freeze({ team: ["1", "2"], elsewhere: ["4"] });

// "assistant" keeps its workspace's memory; "teacher" is a privacy class, a learner's private thread, which never sees it.
const APP_CONFIG = Object.freeze({
  surfaceDefinitions: { assistant: { enabled: true, requiresWorkspace: true }, teacher: { enabled: true, requiresWorkspace: true } },
  assistantSurfaces: {
    assistant: { settingsSurfaceId: "assistant", configScope: "workspace" },
    teacher: { settingsSurfaceId: "teacher", configScope: "workspace" }
  },
  assistantServer: { assistant: { memory: "workspace" }, teacher: { memory: "none" } }
});

/** The workspace's resolved context for `actor`, as the workspace context contributor gives it: a member's carries their membership. */
function workspaceContext(actor, workspace = TEAM) {
  const member = MEMBERS[workspace.slug].includes(actor.id);
  return { workspace, ...(member ? { membership: { userId: actor.id, roleSid: "member" } } : {}) };
}

/** An action context of `actor` in `workspace` on `surface`, as a request's is once its contributors ran. */
function contextOf(actor, { workspace = TEAM, surface = "assistant" } = {}) {
  return { actor, surface, requestMeta: { resolvedWorkspaceContext: workspaceContext(actor, workspace) } };
}

/** A SQLite database in a directory of the test's own, with the assistant's tables, which `t` removes. */
async function memoryDatabase(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "assistant-memory-"));
  const db = knex({ client: "better-sqlite3", connection: { filename: path.join(directory, "assistant.sqlite") },
    useNullAsDefault: true, pool: { min: 1, max: 1 } });
  t.after(async () => {
    await db.destroy();
    await rm(directory, { recursive: true, force: true });
  });
  await db.schema.createTable("users", table => table.bigInteger("id").primary());
  await db("users").insert([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]);
  for (const migration of [transcriptsMigration, withdrawnDraftColumnMigration, summaryMigration, claimsMigration, leasesMigration,
    memoriesMigration]) {
    await migration.up(db);
  }
  return db;
}

/**
 * The workspace's memory as one server keeps it, on `db`: the memory actions in an action catalogue, as an
 * application registers them, and the events they publish. `run(actor, actionId, input, options)` runs an action as
 * a request does, through the action pipeline's channel, surface and permission checks.
 * @param {import("node:test").TestContext} t
 * @param {import("knex").Knex} db
 */
async function memoryServer(t, db) {
  const store = await createTestAssistantStore(db);
  t.after(() => store.close());
  const published = [];
  const memories = createAssistantMemories({
    repository: store.memories, appConfig: APP_CONFIG,
    workspaceScopeSupport: { resolveWorkspace: context => context.requestMeta.resolvedWorkspaceContext.workspace },
    events: { publish: event => { published.push(event); } }, logger: silentLogger
  });
  const actions = createActionCatalogue();
  actions.register({ contributorId: "test.assistant-memory", domain: "assistant",
    actions: createAssistantMemoryActions({ memories, surfaces: assistantMemorySurfaces(APP_CONFIG) }) });
  function run(actor, actionId, input = {}, { workspace = TEAM, surface = "assistant", channel = "api" } = {}) {
    return actions.execute({ actionId, input: { workspaceSlug: workspace.slug, ...input },
      context: { ...contextOf(actor, { workspace, surface }), channel } });
  }
  return { store, memories, actions, published, run };
}

/** A model step that answers `text` and stops. */
async function* answer(text) {
  yield { choices: [{ delta: { content: text }, finish_reason: "stop" }] };
}

/** A model step that calls the tool `name` once with `input`. */
async function* callsTool(name, input) {
  yield { choices: [{ delta: { tool_calls: [{ index: 0, id: `call-${name}`, function: { name, arguments: JSON.stringify(input) } }] } }] };
  yield { choices: [{ delta: {}, finish_reason: "tool_calls" }] };
}

const textOf = content => typeof content === "string" ? content : content.map(part => part.text || "").join("");

/**
 * The database-backed assistant's chat service over `server`'s memory, with a scripted model: each model step answers
 * from `steps`, and `requests` holds the body of each request the model received. The memory reaches each turn's
 * system prompt as the assistant runtime composes it (createAssistantMemoryPrompt over the person-context prompt), and
 * its actions are the surface's tools.
 * @param {import("node:test").TestContext} t
 * @param {Awaited<ReturnType<typeof memoryServer>>} server
 */
function memoryChat(t, server) {
  const steps = [];
  const requests = [];
  const aiClientFactory = { resolveClient() {
    return { enabled: true, provider: "test", defaultModel: "fixture-model", model: createScriptedModel(body => {
      requests.push(body);
      const step = steps.shift();
      assert.ok(step, "Expected a scripted model step.");
      return step(body);
    }, { model: "fixture-model" }) };
  } };
  const toolCatalog = createSurfaceAwareToolCatalog(server.actions, { appConfig: APP_CONFIG });
  const repositories = { conversationsRepository: server.store.conversations, messagesRepository: server.store.messages };
  const conversationStorage = createSqlConversationStorage(repositories);
  const conversationRuntime = createAssistantConversationRuntime({ storage: conversationStorage,
    conversationsRepository: server.store.conversations, aiClientFactory, toolCatalog, config: APP_CONFIG });
  t.after(() => conversationRuntime.close());
  const chat = createChatService({
    conversationRuntime, conversationStorage, aiClientFactory, serviceToolCatalog: toolCatalog,
    transcriptService: createTranscriptService(repositories), turnRequests: server.store.turnRequests,
    turnLeases: server.store.turnLeases, assistantConfigService: { resolveSystemPrompt: async () => "" },
    personContextPrompt: createAssistantMemoryPrompt({
      prompt: createPersonContextPrompt({ personContext: NO_PERSON_CONTEXT, logger: silentLogger }), memories: server.memories
    }),
    turnAdmission: createTurnAdmission({ turnGuard: NO_TURN_GUARD, logger: silentLogger }),
    workspaceScopeSupport: { resolveWorkspace: context => context.requestMeta.resolvedWorkspaceContext.workspace },
    events: { publish() {} }, appConfig: APP_CONFIG, logger: silentLogger
  });
  /** One person's chat turn on `surface`: its events, and its result once it ends. */
  function send(actor, messageId, input, { surface = "assistant", conversationId = null } = {}) {
    const events = [];
    const streamWriter = Object.fromEntries(["sendMeta", "sendAssistantDelta", "sendAssistantMessage", "sendToolCall", "sendToolResult",
      "sendError", "sendDone"].map(name => [name, event => events.push({ name, ...event })]));
    const ended = chat.streamChat({ targetSurfaceId: surface, messageId, input, ...(conversationId ? { conversationId } : {}) },
      { context: contextOf(actor, { surface }), streamWriter, input: { targetSurfaceId: surface } });
    return { events, ended };
  }
  /** The system prompt a model request carried. */
  const systemPrompt = request => textOf(request.messages.find(message => message.role === "system").content);
  /** The names of the tools a model request offered. */
  const toolNames = request => (request.tools || []).map(tool => tool.function.name);
  return { steps, requests, send, systemPrompt, toolNames, toolCatalog };
}

export { APP_CONFIG, AVA, BEN, CARL, DANA, ELSEWHERE, TEAM, answer, callsTool, contextOf, memoryChat, memoryDatabase, memoryServer, textOf };
