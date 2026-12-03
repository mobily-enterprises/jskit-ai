import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import knex from "knex";
import { verifyConversationStorageContract } from "@jskit-ai/assistant-core/testing/conversation-storage";
import transcriptsMigration from "../migrations/assistant_transcripts_initial.cjs";
import withdrawnDraftColumnMigration from "../migrations/assistant_transcripts_withdrawn_draft_column.cjs";
import summaryMigration from "../migrations/assistant_transcripts_summary.cjs";
import toolArgumentsMigration from "../migrations/assistant_transcripts_tool_arguments.cjs";
import { createSqlConversationStorage } from "../src/server/sqlConversationStorage.js";
import { createTestAssistantStore } from "./support/assistantStore.js";
import { largeWithdrawnDraft } from "./support/withdrawnDraft.js";

test("the SQL conversation storage keeps its contract, cache and summary on MySQL", {
  skip: !process.env.TEST_DB_NAME || !process.env.DB_HOST
}, async () => {
  const environment = process.env;
  const databaseName = `${environment.TEST_DB_NAME}_assistant_transcripts`;
  const connection = { host: environment.DB_HOST, port: Number(environment.DB_PORT), user: environment.DB_USER,
    password: environment.DB_PASSWORD };
  const admin = knex({ client: "mysql2", connection });
  const clients = [];
  const stores = [];
  const connect = async () => {
    const db = knex({ client: "mysql2", connection: { ...connection, database: databaseName } });
    clients.push(db);
    const store = await createTestAssistantStore(db);
    stores.push(store);
    const repositories = { conversationsRepository: store.conversations, messagesRepository: store.messages };
    return { db, ...repositories, storage: createSqlConversationStorage(repositories) };
  };
  try {
    await admin.raw("DROP DATABASE IF EXISTS ??", [databaseName]);
    await admin.raw("CREATE DATABASE ??", [databaseName]);
    const f = await connect();
    await transcriptsMigration.up(f.db);
    await withdrawnDraftColumnMigration.up(f.db);
    await summaryMigration.up(f.db);
    await summaryMigration.up(f.db);
    const conversation = actor => f.conversationsRepository.create({ createdByUserId: actor, surfaceId: "assistant", metadata: {} });

    const first = await conversation("1");
    const other = await conversation("2");
    const scopes = new Map([["actor-a:workspace-a:conversation-a", first.id], ["actor-b:workspace-a:conversation-a", other.id]]);
    await verifyConversationStorageContract({
      read: (scope, callback) => f.storage.read(scopes.get(scope), callback),
      write: (scope, callback) => f.storage.write(scopes.get(scope), callback)
    }, { runtime: true });

    const long = await conversation("1");
    await f.storage.write(long.id, async transaction => {
      for (let index = 0; index < 100; index += 1) {
        const turnId = await transaction.nextTurnId();
        const at = new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
        await transaction.appendMessage(turnId, { role: "user", messageId: `question-${index}`, text: `Question ${index}`, at });
        await transaction.appendMessage(turnId, { role: "assistant", messageId: `answer-${index}`, text: `Answer ${index}`, at });
      }
    });
    const servers = [await connect(), await connect()];
    for (const server of servers) await server.storage.read(long.id, transaction => transaction.listTurnIds());
    const queries = [];
    const listener = query => queries.push(query.sql);
    servers[0].db.on("query", listener);
    const appended = await Promise.all(servers.map((server, index) => server.storage.write(long.id, async transaction => {
      const turnId = await transaction.nextTurnId();
      await transaction.appendMessage(turnId, { role: "user", messageId: `concurrent-${index}`, text: `Concurrent ${index}`,
        at: "2026-02-01T00:00:00.000Z" });
      return turnId;
    })));
    servers[0].db.removeListener("query", listener);
    assert.deepEqual(appended.sort(), ["000101", "000102"], "Concurrent servers allocate distinct turns under the conversation lock");
    const wholeReads = queries.filter(sql => /from `assistant_messages`/u.test(sql) && /order by/u.test(sql));
    assert.ok(wholeReads.length <= 1, "Only a server that lost the race to the other's save reads the conversation again");
    for (const server of servers) {
      assert.deepEqual((await server.storage.read(long.id, transaction => transaction.listTurnIds())).slice(-2), ["000101", "000102"]);
    }

    const text = "A long summary. ".repeat(8_000);
    await servers[1].storage.write(long.id, transaction => transaction.writeSummary({ text, throughTurnId: "000100" }));
    const summarised = await servers[0].storage.read(long.id, async transaction => ({
      summary: await transaction.readSummary(), after: (await transaction.readTurnsAfter("000100")).map(turn => turn.turnId)
    }));
    assert.deepEqual(summarised, { summary: { text, throughTurnId: "000100" }, after: ["000101", "000102"] });

    // A tool call's arguments are its tool_call row's text and its result its tool_result row's: an
    // application may allow up to 1 MiB of each, past the 64 KiB a MySQL TEXT column holds.
    const contentTextType = async () => (await f.db.raw("SELECT DATA_TYPE AS type FROM information_schema.COLUMNS " +
      "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'assistant_messages' AND COLUMN_NAME = 'content_text'"))[0][0].type.toLowerCase();
    assert.equal(await contentTextType(), "text");
    await toolArgumentsMigration.up(f.db);
    await toolArgumentsMigration.up(f.db);
    assert.equal(await contentTextType(), "longtext");
    const proposal = await conversation("1");
    const argumentsText = JSON.stringify({ text: "x".repeat(1024 * 1024 - 11) });
    const call = { id: "propose", name: "documents_propose", arguments: argumentsText, status: "complete",
      at: "2026-03-01T00:00:00.000Z", result: { ok: true, result: { text: "y".repeat(1024 * 1024 - 32) } } };
    const proposed = await f.storage.write(proposal.id, async transaction => {
      const turnId = await transaction.nextTurnId();
      await transaction.appendMessage(turnId, { role: "user", messageId: "propose", text: "Propose a document.", at: call.at });
      await transaction.updateTurnMetadata(turnId, { applicationTools: [call] });
      return turnId;
    });
    const reread = await (await connect()).storage.read(proposal.id, transaction => transaction.readTurn(proposed));
    assert.equal(reread.metadata.applicationTools[0].arguments, argumentsText, "A 1 MiB call's arguments are saved whole");
    assert.deepEqual(reread.metadata.applicationTools[0].result, call.result, "And its 1 MiB result");

    await summaryMigration.down(f.db);
    for (const column of ["summary_text", "summary_through_turn_id", "transcript_revision"]) {
      assert.equal(await f.db.schema.hasColumn("assistant_conversations", column), false);
    }
    await summaryMigration.up(f.db);
    assert.equal(await f.db.schema.hasColumn("assistant_conversations", "transcript_revision"), true);
  } finally {
    for (const store of stores) await store.close();
    for (const client of clients) await client.destroy();
    await admin.raw("DROP DATABASE IF EXISTS ??", [databaseName]);
    await admin.destroy();
  }
});

test("an answer keeps a 1 MiB multibyte withdrawn draft on MySQL, in its own column, with every migration the package ships", {
  skip: !process.env.TEST_DB_NAME || !process.env.DB_HOST
}, async () => {
  const environment = process.env;
  const databaseName = `${environment.TEST_DB_NAME}_assistant_drafts`;
  const connection = { host: environment.DB_HOST, port: Number(environment.DB_PORT), user: environment.DB_USER,
    password: environment.DB_PASSWORD };
  const admin = knex({ client: "mysql2", connection });
  let db;
  let store;
  try {
    await admin.raw("DROP DATABASE IF EXISTS ??", [databaseName]);
    await admin.raw("CREATE DATABASE ?? CHARACTER SET utf8mb4", [databaseName]);
    db = knex({ client: "mysql2", connection: { ...connection, database: databaseName } });
    // The package's migrations as an application's migrate run applies them: every file, in knex's order.
    await db.migrate.latest({ directory: fileURLToPath(new URL("../migrations", import.meta.url)), loadExtensions: [".cjs"] });
    // The draft has a column of its own, added at the end of the table: widening metadata_json copied the whole table
    // and held its writes (85 s for 500,000 rows on MariaDB 11.4), while adding a nullable column is instant.
    const [columns] = await db.raw("SELECT column_name AS name, data_type AS type FROM information_schema.columns " +
      "WHERE table_schema = ? AND table_name = 'assistant_messages' AND column_name IN ('metadata_json', 'withdrawn_json') ORDER BY column_name",
    [databaseName]);
    assert.deepEqual(columns.map(column => [column.name, column.type]), [["metadata_json", "text"], ["withdrawn_json", "longtext"]]);
    store = await createTestAssistantStore(db);
    await largeWithdrawnDraft(store);
  } finally {
    await store?.close();
    await db?.destroy();
    await admin.raw("DROP DATABASE IF EXISTS ??", [databaseName]);
    await admin.destroy();
  }
});
