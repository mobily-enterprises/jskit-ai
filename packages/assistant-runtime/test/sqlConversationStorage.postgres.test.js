import assert from "node:assert/strict";
import test from "node:test";
import knexLib from "knex";
import { requireTestDatabase } from "@jskit-ai/database-runtime/server/testDatabases";
import { verifyConversationStorageContract } from "@jskit-ai/assistant-core/testing/conversation-storage";
import transcriptsMigration from "../migrations/assistant_transcripts_initial.cjs";
import withdrawnDraftColumnMigration from "../migrations/assistant_transcripts_withdrawn_draft_column.cjs";
import summaryMigration from "../migrations/assistant_transcripts_summary.cjs";
import { createSqlConversationStorage } from "../src/server/sqlConversationStorage.js";
import { createTestAssistantStore } from "./support/assistantStore.js";
import { largeWithdrawnDraft } from "./support/withdrawnDraft.js";

// A PostgreSQL test on a run for another database, such as CI's MariaDB run, is left to the PostgreSQL run.
const POSTGRES_ELSEWHERE = process.env.DB_CLIENT && process.env.DB_CLIENT !== "pg"
  ? `a PostgreSQL test, on a ${process.env.DB_CLIENT} run`
  : false;

/**
 * The assistant's tables in a PostgreSQL schema of the test's own in TEST_DB_NAME, dropped after it. `connect()`
 * is one more server on them: its own Knex, store and storage, with nothing cached.
 * @param {import("node:test").TestContext} context
 */
async function openPostgresAssistant(context) {
  const database = requireTestDatabase(process.env);
  const schema = `${database}_assistant_${process.pid}`;
  if (schema.length > 63) throw new Error(`Test schema name ${schema} is longer than PostgreSQL's 63 characters.`);
  const connection = { host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 5432, user: process.env.DB_USER,
    password: process.env.DB_PASSWORD, database };
  const admin = knexLib({ client: "pg", connection, pool: { min: 0, max: 1 } });
  const clients = [];
  const stores = [];
  context.after(async () => {
    try {
      for (const store of stores) await store.close();
      for (const client of clients) await client.destroy();
      await admin.raw("DROP SCHEMA IF EXISTS ?? CASCADE", [schema]);
    } finally {
      await admin.destroy();
    }
  });
  await admin.raw("DROP SCHEMA IF EXISTS ?? CASCADE", [schema]);
  await admin.raw("CREATE SCHEMA ??", [schema]);
  async function connect() {
    const db = knexLib({ client: "pg", connection, searchPath: [schema], pool: { min: 0, max: 4 } });
    clients.push(db);
    const store = await createTestAssistantStore(db);
    stores.push(store);
    const repositories = { conversationsRepository: store.conversations, messagesRepository: store.messages };
    return { db, ...repositories, storage: createSqlConversationStorage(repositories) };
  }
  const first = await connect();
  await transcriptsMigration.up(first.db);
  await withdrawnDraftColumnMigration.up(first.db);
  await summaryMigration.up(first.db);
  const conversation = actor => first.conversationsRepository.create({ createdByUserId: actor, surfaceId: "assistant", metadata: {} });
  return { ...first, connect, conversation };
}

test("the SQL conversation storage keeps its contract and its revisions on PostgreSQL", { skip: POSTGRES_ELSEWHERE }, async t => {
  const f = await openPostgresAssistant(t);
  const first = await f.conversation("1");
  const other = await f.conversation("2");
  const scopes = new Map([["actor-a:workspace-a:conversation-a", first.id], ["actor-b:workspace-a:conversation-a", other.id]]);
  await verifyConversationStorageContract({
    read: (scope, callback) => f.storage.read(scopes.get(scope), callback),
    write: (scope, callback) => f.storage.write(scopes.get(scope), callback)
  }, { runtime: true });

  // The revision stamps live in the rows: another server reads the same revision and the same changed turns.
  const chat = await f.conversation("1");
  await f.storage.write(chat.id, async transaction => {
    for (let index = 0; index < 2; index += 1) {
      const turnId = await transaction.nextTurnId();
      const at = new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
      await transaction.appendMessage(turnId, { role: "user", messageId: `turn-${index}`, text: `Question ${index}`, at,
        turnMetadata: { runtime: { status: "complete" } } });
      await transaction.appendMessage(turnId, { role: "assistant", messageId: `turn-${index}:reply-1`, text: `Answer ${index}`, at });
    }
  });
  const changesAfter = (storage, after) => storage.read(chat.id, transaction => transaction.readChangesAfter(after));
  const before = await f.storage.read(chat.id, transaction => transaction.readRevision());
  await f.storage.write(chat.id, transaction => transaction.replaceAssistant("000001", { role: "assistant", text: "A corrected answer" }));
  await f.storage.write(chat.id, transaction => transaction.updateTurnMetadata("000002", { product: { edited: true } }));
  const here = await changesAfter(f.storage, before);
  const there = await changesAfter((await f.connect()).storage, before);
  assert.equal(here.revision, before + 2);
  assert.deepEqual(there, here);
  assert.deepEqual(there.turns.map(turn => [turn.turnId, turn.assistant.transcriptRevision, turn.metadata.transcriptRevision]),
    [["000001", { added: before, changed: before + 1 }, before], ["000002", { added: before, changed: before }, before + 2]]);
});

test("an answer keeps a 1 MiB multibyte withdrawn draft on PostgreSQL", { skip: POSTGRES_ELSEWHERE }, async t => {
  const f = await openPostgresAssistant(t);
  await largeWithdrawnDraft({ conversations: f.conversationsRepository, messages: f.messagesRepository });
});
