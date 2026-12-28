import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createPackageTestKnex, requireTestDatabase } from "@jskit-ai/database-runtime/server/testDatabases";
import { expectFlatQueries } from "@jskit-ai/resource-runtime/test";
import transcriptsMigration from "../migrations/assistant_transcripts_initial.cjs";
import withdrawnDraftColumnMigration from "../migrations/assistant_transcripts_withdrawn_draft_column.cjs";
import summaryMigration from "../migrations/assistant_transcripts_summary.cjs";
import workspaceSurfaceIndexMigration from "../migrations/assistant_transcripts_workspace_surface_index.cjs";
import { createTranscriptService } from "../src/server/services/transcriptService.js";
import { createTestAssistantStore } from "./support/assistantStore.js";

// A surface's conversations are private (each person's own) or shared (every one of the workspace's) over the same
// rows: what each setting lists and opens, that switching between them writes nothing, and that a shared list costs a
// page whatever the workspace holds.
let knex = null;
let store = null;
const teardown = [];
// The claimed database's teardown runs once the store is closed.
const owner = { after: cleanup => teardown.push(cleanup) };

before(async () => {
  knex = await createPackageTestKnex(owner, { environment: process.env });
  await transcriptsMigration.up(knex);
  await withdrawnDraftColumnMigration.up(knex);
  await summaryMigration.up(knex);
  await workspaceSurfaceIndexMigration.up(knex);
  store = await createTestAssistantStore(knex);
});

after(async () => {
  await store?.close();
  for (const cleanup of teardown) await cleanup();
});

const surface = shared => ({ targetSurfaceId: "assistant", runtimeSurfaceRequiresWorkspace: true, sharedConversations: shared });

async function rows() {
  return { conversations: await knex("assistant_conversations").orderBy("id"), messages: await knex("assistant_messages").orderBy("id") };
}

test("private and shared read the same rows: each person's own, or the workspace's, and switching writes nothing", async () => {
  requireTestDatabase(process.env);
  const conversations = store.conversations;
  const transcripts = createTranscriptService({ conversationsRepository: conversations, messagesRepository: store.messages });
  const create = (userId, workspaceId, surfaceId = "assistant") =>
    conversations.create({ createdByUserId: userId, workspaceId, surfaceId, title: `${userId} in ${workspaceId} on ${surfaceId}` });
  const avas = await create("1", "7");
  const bens = await create("2", "7");
  const otherWorkspace = await create("2", "8");
  const otherSurface = await create("2", "7", "other");
  const ava = { id: "1" };
  const ben = { id: "2" };
  const workspace = { id: "7" };
  const before = await rows();

  const listed = async (shared, user = ava) =>
    (await transcripts.listConversationsForUser(surface(shared), workspace, user)).items.map(item => item.id);
  assert.deepEqual(await listed(false), [avas.id], "Private: Ava's own conversation alone");
  assert.deepEqual(await listed(true), [bens.id, avas.id], "Shared: the workspace's conversations on the surface, newest first");
  assert.deepEqual(await listed(false), [avas.id], "Back to private, the same rows show only her own again");
  assert.deepEqual(await listed(true, ben), [bens.id, avas.id], "Every member reads the same shared list");

  const opened = (shared, id, user = ava) => transcripts.getConversationMessagesForUser(surface(shared), workspace, user, id);
  assert.equal((await opened(true, bens.id)).conversation.id, bens.id, "Shared: Ava opens Ben's conversation");
  for (const [shared, id, reason] of [
    [false, bens.id, "a private conversation of someone else"],
    [true, otherWorkspace.id, "another workspace's conversation"],
    [true, otherSurface.id, "another surface's conversation"],
    [true, "999999", "an unknown id"]
  ]) {
    await assert.rejects(opened(shared, id), { status: 404, code: "assistant.runtime.conversation.notFound" }, reason);
  }
  await assert.rejects(transcripts.listConversationsForUser(surface(true), workspace, null), { status: 401 },
    "Signed out, nothing is listed");
  assert.deepEqual(await conversations.findByIdForActorScope(bens.id, { workspaceId: null, actorUserId: "1", surfaceId: "assistant",
    shared: true }), null, "A shared read names its workspace");

  // A turn in a shared conversation continues it, whoever started it.
  const continued = await transcripts.createConversationForTurn(surface(true), workspace, ava, { conversationId: bens.id });
  assert.equal(continued.conversation.id, bens.id);
  await assert.rejects(transcripts.createConversationForTurn(surface(false), workspace, ava, { conversationId: bens.id }),
    { status: 404 }, "Private: nobody continues someone else's conversation");
  assert.deepEqual(await rows(), before, "Listing and opening in either mode change no row");
});

test("a shared list sends the same statements at 3 conversations and at 300, and its pages cover each conversation once", async () => {
  requireTestDatabase(process.env);
  const conversations = store.conversations;
  let workspace = 100;
  const counted = await expectFlatQueries({
    sizes: [3, 300],
    knex,
    environment: process.env,
    async seed(size) {
      workspace += 1;
      const now = new Date();
      // Several authors in this workspace, and as many conversations in another one the list must leave out.
      // In batches: SQLite takes at most 500 rows in one insert.
      await knex.batchInsert("assistant_conversations", Array.from({ length: size * 2 }, (_, index) => ({
        workspace_id: index < size ? workspace : workspace + 1000, created_by_user_id: String(1 + (index % 3)),
        surface_id: "assistant", title: `Conversation ${index}`, started_at: now, created_at: now, updated_at: now
      })), 200);
      return String(workspace);
    },
    run: workspaceId => conversations.listForActorScope({ workspaceId, actorUserId: "1", surfaceId: "assistant", shared: true,
      pagination: { limit: 20 } })
  });
  assert.deepEqual(counted.map(({ size }) => size), [3, 300]);
  assert.equal(counted[1].count, counted[0].count, "The page of 20 costs the same statements at 300 conversations as at 3");

  const workspaceId = String(workspace);
  const seen = [];
  let cursor = null;
  do {
    const page = await conversations.listForActorScope({ workspaceId, actorUserId: "2", surfaceId: "assistant", shared: true,
      pagination: { limit: 40, ...(cursor ? { cursor } : {}) } });
    seen.push(...page.items.map(item => item.id));
    assert.ok(page.items.every(item => item.workspaceId === workspaceId));
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(seen.length, 300);
  assert.equal(new Set(seen).size, 300, "Each conversation appears on one page, once");
});

/**
 * A captured PostgreSQL statement in the form `knex.raw` takes: the `query` event carries it with the driver's `$1..$n`
 * placeholders, and `knex.raw` binds `?` ones, so each `$n` becomes `?` with its value, in the order they appear, and a
 * literal `?` is escaped.
 */
function knexFormStatement({ sql, bindings }) {
  const ordered = [];
  const text = sql.replace(/\?/gu, "\\?").replace(/\$(\d+)/gu, (_, position) => {
    ordered.push(bindings[Number(position) - 1]);
    return "?";
  });
  return { sql: text, bindings: ordered };
}

/** The plan the database chooses for `query`, as one text: MySQL's `EXPLAIN` rows, PostgreSQL's plan, SQLite's query plan. */
async function queryPlan(query) {
  const client = String(knex.client.config.client);
  if (/sqlite/u.test(client)) return JSON.stringify(await knex.raw(`explain query plan ${query.sql}`, query.bindings));
  if (/pg|postgres/u.test(client)) {
    const { sql, bindings } = knexFormStatement(query);
    return JSON.stringify((await knex.raw(`explain ${sql}`, bindings)).rows);
  }
  return JSON.stringify((await knex.raw(`explain ${query.sql}`, query.bindings))[0]);
}

test("a shared list's page is found through the workspace and surface index, not by walking every conversation", async () => {
  requireTestDatabase(process.env);
  const now = new Date();
  await knex.batchInsert("assistant_conversations", Array.from({ length: 3000 }, (_, index) => ({
    workspace_id: 500 + (index % 30), created_by_user_id: String(1 + (index % 5)), surface_id: index % 2 ? "assistant" : "other",
    title: "Conversation", started_at: now, created_at: now, updated_at: now
  })), 200);
  const client = String(knex.client.config.client);
  if (/mysql/u.test(client)) await knex.raw("analyze table assistant_conversations");
  else if (/pg|postgres/u.test(client)) await knex.raw("analyze assistant_conversations");
  const statements = [];
  const record = query => statements.push(query);
  knex.on("query", record);
  try {
    await store.conversations.listForActorScope({ workspaceId: "507", actorUserId: "1", surfaceId: "assistant", shared: true,
      pagination: { limit: 20 } });
  } finally {
    knex.off("query", record);
  }
  const list = statements.find(query => /from [`"]assistant_conversations[`"]/u.test(query.sql));
  assert.ok(list, "The list reads assistant_conversations");
  assert.match(await queryPlan(list), /idx_assistant_conversations_workspace_surface_id/u);
});
