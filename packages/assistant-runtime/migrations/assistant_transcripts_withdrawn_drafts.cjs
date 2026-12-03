// An answer that replaced a reply a check sent back keeps that reply, its withdrawn draft, in its row's
// metadata_json, and a draft is as long as an answer may be. MySQL's TEXT holds 64 KiB, so a long multibyte draft
// failed the turn's save ("Data too long"): on MySQL and MariaDB metadata_json becomes LONGTEXT, as content_text
// already is. PostgreSQL's and SQLite's text has no such limit and stays as it is.
exports.up = async function up(knex) {
  if (!/mysql|maria/iu.test(String(knex.client.config.client))) return;
  await knex.schema.alterTable("assistant_messages", table => {
    table.text("metadata_json", "longtext").nullable().alter();
  });
};

// Narrowing metadata_json back to TEXT would cut longer saved drafts, so it stays LONGTEXT.
exports.down = async function down() {};
