const TABLE_NAME = "push_pauses";

// When a sender of one kind (webpush, apns or fcm) may send again after Apple, Google or a browser's push service
// answered "slow down" (429 or 503) with how long to wait: one row per kind, written by the server that heard it and
// read by every server before it sends, so no server keeps sending into the wait. The table joins no other table.
async function createPauses(knex) {
  if (await knex.schema.hasTable(TABLE_NAME)) return;
  await knex.schema.createTable(TABLE_NAME, (table) => {
    table.bigIncrements("id").unsigned().primary();
    table.string("kind", 16).notNullable();
    table.timestamp("paused_until").notNullable();
    table.timestamp("created_at").notNullable().defaultTo(knex.fn.now());
    table.timestamp("updated_at").notNullable().defaultTo(knex.fn.now());
    table.unique(["kind"], { indexName: "uq_push_pauses_kind" });
  });
}

exports.up = async function up(knex) {
  // On MySQL and MariaDB the table takes the collation of the application's tables already there.
  const { migrateInExistingCollation } = await import("@jskit-ai/database-runtime/server/tableCollationMigrations");
  await migrateInExistingCollation(knex, {
    migration: "push_pauses.cjs",
    up: createPauses,
    tables: [TABLE_NAME],
    referenceTables: ["push_devices", "users", "knex_migrations"]
  });
  await createPauses(knex);
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE_NAME);
};
