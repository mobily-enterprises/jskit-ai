// An app session's refresh token rotates on every use. The session keeps the hash of the token it replaced, so a
// stolen old token presented again is recognised, and the whole session revoked. Null for sessions that never rotated.
const SESSIONS_TABLE = "auth_local_sessions";
const COLUMN = "previous_token_hash";
const INDEX = "idx_auth_local_sessions_previous_token_hash";

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn(SESSIONS_TABLE, COLUMN))) {
    await knex.schema.alterTable(SESSIONS_TABLE, (table) => {
      table.string(COLUMN, 128).nullable();
      table.index([COLUMN], INDEX);
    });
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasColumn(SESSIONS_TABLE, COLUMN)) {
    await knex.schema.alterTable(SESSIONS_TABLE, (table) => {
      table.dropIndex([COLUMN], INDEX);
      table.dropColumn(COLUMN);
    });
  }
};
