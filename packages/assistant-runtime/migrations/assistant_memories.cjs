const MEMORIES_TABLE = "assistant_memories";

// One row per workspace whose assistant memory was ever saved: the note the assistant reads on every turn of a surface
// that keeps it (assistantServer.<surfaceId>.memory "workspace"). memory_text is the whole note; revision counts its
// saves, and a save names the revision it read, so of two saves made against one revision exactly one is written
// (a conditional update on every server). updated_by_user_id and updated_by_name say who saved it last, the name as it
// was then; updated_at is when. A workspace with no row reads as revision 0 and an empty note.
async function createMemories(knex) {
  if (await knex.schema.hasTable(MEMORIES_TABLE)) return;
  await knex.schema.createTable(MEMORIES_TABLE, table => {
    table.bigInteger("workspace_id").unsigned().notNullable().primary();
    table.text("memory_text").notNullable();
    table.integer("revision").unsigned().notNullable().defaultTo(0);
    table.bigInteger("updated_by_user_id").unsigned().nullable();
    table.string("updated_by_name", 160).nullable();
    table.dateTime("updated_at").nullable();
  });
}

exports.up = async function up(knex) {
  // On MySQL and MariaDB the table takes the collation of the assistant's tables already there.
  const { migrateInExistingCollation } = await import("@jskit-ai/database-runtime/server/tableCollationMigrations");
  await migrateInExistingCollation(knex, {
    migration: "assistant_memories.cjs",
    up: createMemories,
    tables: [MEMORIES_TABLE],
    referenceTables: ["assistant_conversations", "assistant_config", "users", "knex_migrations"]
  });
  await createMemories(knex);
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(MEMORIES_TABLE);
};
