import assert from "node:assert/strict";
import test from "node:test";
import { upgradeConversationRuntimeState } from "@jskit-ai/assistant-core/server/conversation";
import migration from "../migrations/assistant_transcripts_runtime_state_version_4.cjs";
import { createSqlConversationStorage } from "../src/server/sqlConversationStorage.js";
import { createAssistantConversationRuntime } from "../src/server/createAssistantRuntime.js";
import { createTestAssistantStore } from "./support/assistantStore.js";
import { assistantDatabase } from "./support/chatStreamServer.js";

// Runtime records as 0.2.174 stored them in assistant_conversations.metadata_json (the conversations repository's
// JSON.stringify of the conversation's metadata), at version 3.
const at = "2026-10-02T00:00:00.000Z";
const configuration = { systemPrompt: "Answer briefly.", integrationId: "assistant" };

// An API conversation, as this package's runtime creates them, after 0.2.174 opened it with no turns: its storage keeps
// revisions, so the open saved the API segment's cursor (seenThrough) and the revision it opened at (openedThrough).
const apiV3 = { version: 3, segmentId: "segment-api", engine: "api", configuration, predecessors: [], seen: {}, lastEngine: "api",
  seenThrough: 0, openedThrough: 0 };

// A native conversation mid-delivery: its request carries the native fields of an attempted prompt, and it succeeds an
// API segment.
const codexV3 = { version: 3, segmentId: "segment-1", engine: "codex", configuration: { model: "gpt-test" }, binding: { threadId: "t-1" },
  seen: { "turn-1/user/": "v1", "turn-1/assistant/": "v2" }, seenThrough: 41, lastEngine: "codex",
  predecessors: [{ segmentId: "segment-0", engine: "api", configuration, seen: { "turn-0/user/": "v0" }, successorId: "segment-1",
    replacement: { operationId: "op-0", expectedSegmentId: "segment-0", operation: "select" } }],
  request: { messageId: "m-7", text: "Hi", attachments: [], at, origin: "user", message: "Earlier context\n\nHi", displayMessage: "Hi",
    displayAttachments: [], attachmentIds: [], seen: {}, seenThrough: 41, attempted: true, threadId: "t-1",
    turnMetadata: { runtime: { engine: "codex" } } } };

// Both a preparing replacement and a successor still waiting for its briefing: the upgrade cannot tell which is current.
const ambiguousV3 = { version: 3, segmentId: "segment-2", engine: "claude", configuration: { model: "claude-test" },
  binding: { conversationId: "c-2" }, seen: {}, lastEngine: "codex", continuity: "Earlier context", continuityAttachments: [],
  predecessors: [{ segmentId: "segment-1", engine: "codex", configuration: { model: "gpt-test" }, binding: { threadId: "t-1" }, seen: {},
    successorId: "segment-2", replacement: { operationId: "op-1", expectedSegmentId: "segment-1", operation: "replace", briefing: "Handover" } }],
  replacement: { segmentId: "segment-3", engine: "api", configuration, reason: "renewal",
    request: { operationId: "op-2", expectedSegmentId: "segment-2", operation: "replace", briefing: "Second handover" },
    continuity: "Earlier context", continuityAttachments: [], seen: {} } };

const v2 = { version: 2, segmentId: "segment-old", engine: "api", configuration, predecessors: [], seen: {} };
const v4 = { version: 4, segmentId: "segment-new", engine: "api", configuration, predecessors: [],
  changeover: { lastEngine: "api", engines: { api: { seen: {} } } } };

const TABLE = "assistant_conversations";
const row = metadata => ({ surface_id: "assistant", created_by_user_id: 1, metadata_json: metadata ? JSON.stringify(metadata) : null });
const upgraded = metadata => upgradeConversationRuntimeState({ metadata, conversationLog: [] }).metadata;

async function database(t) {
  const db = await assistantDatabase();
  t.after(() => db.destroy());
  return db;
}

async function insert(db, metadata) {
  const [id] = await db(TABLE).insert(row(metadata));
  return id;
}

const stored = async (db, id) => db(TABLE).where({ id }).first();

// The queries one run of the migration sends: its reads of conversations and its writes of them.
async function migrateCounting(db) {
  const queries = [];
  const listen = query => queries.push(query.sql);
  db.on("query", listen);
  try {
    await migration.up(db);
  } finally {
    db.off("query", listen);
  }
  return { reads: queries.filter(sql => /^select/iu.test(sql)).length, writes: queries.filter(sql => /^update/iu.test(sql)).length,
    total: queries.length };
}

test("the migration stores each version 3 runtime as the offline upgrade's version 4 and leaves every other row as it was", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const db = await database(t);
  assert.throws(() => upgradeConversationRuntimeState({ metadata: { runtime: ambiguousV3 }, conversationLog: [] }),
    { code: "conversation_runtime_upgrade_unavailable" });
  const ids = {
    api: await insert(db, { runtime: apiV3, application: { kept: true } }),
    codex: await insert(db, { runtime: codexV3 }),
    none: await insert(db, { application: { kept: true } }),
    empty: await insert(db, null),
    v2: await insert(db, { runtime: v2 }),
    ambiguous: await insert(db, { runtime: ambiguousV3 }),
    v4: await insert(db, { runtime: v4 })
  };
  const before = Object.fromEntries(await Promise.all(Object.entries(ids).map(async ([name, id]) => [name, await stored(db, id)])));

  await migration.up(db);

  for (const name of ["api", "codex"]) {
    const after = await stored(db, ids[name]);
    const expected = upgraded(JSON.parse(before[name].metadata_json));
    assert.equal(expected.runtime.version, 4, name);
    assert.equal(after.metadata_json, JSON.stringify(expected), `${name}: the stored metadata is the upgrade's, byte for byte`);
    assert.deepEqual({ ...after, metadata_json: null }, { ...before[name], metadata_json: null }, `${name}: no other column changes`);
  }
  const codex = JSON.parse((await stored(db, ids.codex)).metadata_json).runtime;
  assert.equal(JSON.stringify(codex.changeover.engines.codex.seen), JSON.stringify(codexV3.seen), "Seen maps are copied as saved");
  assert.equal(JSON.stringify(codex.changeover.engines.api.seen), JSON.stringify(codexV3.predecessors[0].seen));
  assert.equal(codex.changeover.engines.codex.pending.message, codexV3.request.message, "The frozen prompt is kept");
  for (const name of ["none", "empty", "v2", "ambiguous", "v4"]) {
    assert.deepEqual(await stored(db, ids[name]), before[name], `${name}: unchanged`);
  }

  assert.equal(warn.mock.callCount(), 1, "One warning per run names the refused conversations");
  const [message] = warn.mock.calls[0].arguments;
  assert.match(message, new RegExp(`conversation ${ids.ambiguous}: This conversation has more than one unfinished replacement`, "u"));
  assert.match(message, /upgradeConversationRuntimeState/u);
  for (const name of ["api", "codex", "none", "empty", "v2", "v4"]) {
    assert.doesNotMatch(message, new RegExp(`conversation ${ids[name]}:`, "u"), name);
  }

  // A second run finds nothing to convert: it writes nothing and reports the same refused conversation.
  const afterFirst = await db(TABLE).orderBy("id");
  const second = await migrateCounting(db);
  assert.equal(second.writes, 0);
  assert.deepEqual(await db(TABLE).orderBy("id"), afterFirst);
  assert.equal(warn.mock.callCount(), 2);
  assert.equal(warn.mock.calls[1].arguments[0], message);
});

test("the migration reads conversations a page at a time and skips rows without a version 3 runtime in the query", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const small = await database(t);
  await small.batchInsert(TABLE, Array.from({ length: 1200 }, () => row({ application: { kept: true } })), 200);
  await small.batchInsert(TABLE, Array.from({ length: 3 }, () => row({ runtime: apiV3 })), 200);
  const large = await database(t);
  await large.batchInsert(TABLE, Array.from({ length: 1200 }, () => row({ runtime: apiV3 })), 200);

  // 3 conversations to convert among 1,203: one read, which never returns the 1,200 without a runtime.
  assert.deepEqual(await migrateCounting(small), { reads: 1, writes: 3, total: 4 });
  // 1,200 to convert: three pages of at most 500, and one write per converted conversation.
  assert.deepEqual(await migrateCounting(large), { reads: 3, writes: 1200, total: 1203 });
  const versions = await large(TABLE).select("metadata_json");
  assert.equal(versions.every(({ metadata_json: json }) => JSON.parse(json).runtime.version === 4), true);
  assert.equal(warn.mock.callCount(), 0, "Nothing refused, nothing reported");
});

test("a conversation 0.2.174 stored is refused at open before the migration and opens after it", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const db = await assistantDatabase();
  const store = await createTestAssistantStore(db);
  const conversationsRepository = store.conversations;
  const storage = createSqlConversationStorage({ conversationsRepository, messagesRepository: store.messages });
  const runtime = createAssistantConversationRuntime({ storage, conversationsRepository,
    aiClientFactory: { resolveClient: () => assert.fail("Opening a conversation runs no model") },
    toolCatalog: { resolveToolSet: () => ({ tools: [] }), executeToolCall: () => assert.fail("Opening a conversation runs no tool") } });
  t.after(async () => {
    await runtime.close();
    await store.close();
    await db.destroy();
  });
  const conversation = await conversationsRepository.create({ createdByUserId: "1", surfaceId: "assistant", metadata: { runtime: apiV3 } });
  const open = () => runtime.open({ id: conversation.id,
    context: { actor: { id: "1" }, surface: "assistant", assistantRequest: { conversation, workspace: null } } });

  await assert.rejects(open(), { code: "conversation_storage_version", message: /upgradeConversationRuntimeState/u });
  await migration.up(db);
  const opened = await open();
  const state = await opened.read();
  assert.equal(state.segmentId, apiV3.segmentId);
  assert.equal(state.engine, "api");
  assert.equal(state.status, "ready");
  const { runtime: saved } = JSON.parse((await stored(db, conversation.id)).metadata_json);
  assert.equal(saved.version, 4);
  assert.deepEqual(saved.changeover, upgraded({ runtime: apiV3 }).runtime.changeover);
  assert.equal(warn.mock.callCount(), 0);
});
