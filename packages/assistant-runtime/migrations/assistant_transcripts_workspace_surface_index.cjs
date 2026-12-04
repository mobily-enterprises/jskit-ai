// A surface's conversation list, newest first, reads one page: the conversations of one workspace and surface in id
// order (a shared surface's every member's, a private surface's one person's). Without an index on those columns
// MySQL walks the primary key newest first and skips other workspaces' rows until the page fills, so a page costs
// what the whole table holds. This index finds the page directly. It changes no row.
//
// Building it reads the table once. MySQL and MariaDB build it in place while rows are still written (InnoDB's online
// ADD INDEX); PostgreSQL's plain CREATE INDEX, which a migration's transaction allows, holds writes to the table
// until it is built, a few seconds at a million conversations.
//
// Knex runs a directory's migrations in file name order, which puts this one after assistant_transcripts_initial.
const TABLE = "assistant_conversations";
const INDEX = "idx_assistant_conversations_workspace_surface_id";

exports.up = async function up(knex) {
  await knex.schema.alterTable(TABLE, table => {
    table.index(["workspace_id", "surface_id", "id"], INDEX);
  });
};

exports.down = async function down(knex) {
  await knex.schema.alterTable(TABLE, table => {
    table.dropIndex(["workspace_id", "surface_id", "id"], INDEX);
  });
};
