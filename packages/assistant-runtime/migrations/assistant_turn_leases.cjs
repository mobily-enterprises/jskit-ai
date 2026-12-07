const LEASES_TABLE = "assistant_turn_leases";

// One row per conversation of the database-backed assistant: the lease of the turn running it, which every copy of
// the application reads and writes, so a conversation runs one turn at a time across all of them. holder_token is the
// running turn's receipt (assistant_turn_requests.claim_token), null when none runs, and turn_request_id that
// receipt's id; expires_at, in milliseconds since the epoch, is when its lease runs out unless its server beats again;
// beat counts the changes of holder and lease; stop_seq counts the conversation's Stops, the last described by
// stop_json; interrupt_token names the running turn a new message stopped, described by interrupt_json.
async function createLeases(knex) {
  if (await knex.schema.hasTable(LEASES_TABLE)) return;
  await knex.schema.createTable(LEASES_TABLE, table => {
    table.bigInteger("conversation_id").unsigned().notNullable().primary()
      .references("id").inTable("assistant_conversations").onDelete("CASCADE");
    table.string("holder_token", 36).nullable();
    table.string("message_sid", 128).nullable();
    table.bigInteger("turn_request_id").unsigned().nullable();
    table.bigInteger("expires_at").notNullable().defaultTo(0);
    table.bigInteger("beat").unsigned().notNullable().defaultTo(0);
    table.bigInteger("stop_seq").unsigned().notNullable().defaultTo(0);
    table.text("stop_json").nullable();
    table.string("interrupt_token", 36).nullable();
    table.text("interrupt_json").nullable();
  });
}

exports.up = async function up(knex) {
  // On MySQL and MariaDB the table takes the collation of the assistant's tables already there.
  const { migrateInExistingCollation } = await import("@jskit-ai/database-runtime/server/tableCollationMigrations");
  await migrateInExistingCollation(knex, {
    migration: "assistant_turn_leases.cjs",
    up: createLeases,
    tables: [LEASES_TABLE],
    referenceTables: ["assistant_conversations", "assistant_config", "users", "knex_migrations"]
  });
  await createLeases(knex);
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(LEASES_TABLE);
};
