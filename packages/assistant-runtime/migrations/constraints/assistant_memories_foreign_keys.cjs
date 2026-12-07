// workspaces-core's migrations run after assistant-runtime's, and an application may create workspaces itself, so a
// workspace's assistant memory gets its workspaces key in this later phase, when that table exists: deleting a
// workspace deletes its memory. An application without workspaces gets none.
const MEMORY_KEYS = [
  { tableName: "assistant_memories", columnName: "workspace_id", parentTable: "workspaces", onDelete: "CASCADE" }
];

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable("workspaces"))) {
    return;
  }
  const { addMissingForeignKey } = await import("@jskit-ai/database-runtime/server/foreignKeyMigrations");
  for (const key of MEMORY_KEYS) {
    await addMissingForeignKey(knex, key);
  }
};

exports.down = async function down(knex) {
  const { dropForeignKeyIfPresent } = await import("@jskit-ai/database-runtime/server/foreignKeyMigrations");
  for (const key of MEMORY_KEYS) {
    await dropForeignKeyIfPresent(knex, key);
  }
};
