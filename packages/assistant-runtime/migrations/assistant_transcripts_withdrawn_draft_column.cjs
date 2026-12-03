// An answer that replaced a reply a check sent back keeps that reply, its withdrawn draft, and a draft is as long as an
// answer may be. It has a nullable column of its own, LONGTEXT on MySQL and MariaDB (TEXT holds 64 KiB), text elsewhere,
// added at the end of the table: MariaDB and MySQL 8 add it in place at once, while widening metadata_json copied the
// whole table and held its writes (85 s for 500,000 messages on MariaDB 11.4).
exports.up = async function up(knex) {
  await knex.schema.alterTable("assistant_messages", table => {
    table.text("withdrawn_json", "longtext").nullable();
  });
};

exports.down = async function down(knex) {
  await knex.schema.alterTable("assistant_messages", table => {
    table.dropColumn("withdrawn_json");
  });
};
