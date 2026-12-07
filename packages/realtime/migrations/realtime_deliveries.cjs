const DELIVERIES_TABLE = "realtime_deliveries";

// One realtime event on its way to the other servers sharing the database: its id, which orders the events and lets
// each server read only those after the last it read, the server that published it, the event (its socket event name,
// public payload and target rooms) as JSON, and when it was published, in milliseconds since the epoch, by whose index
// rows older than two minutes are deleted. The table joins no other table and no key points at it.
async function createDeliveries(knex) {
  if (await knex.schema.hasTable(DELIVERIES_TABLE)) return;
  await knex.schema.createTable(DELIVERIES_TABLE, (table) => {
    table.bigIncrements("id");
    table.string("origin", 36).notNullable();
    table.text("envelope", "mediumtext").notNullable();
    table.bigInteger("created_at").notNullable();
    table.index(["created_at"], "idx_realtime_deliveries_created");
  });
}

exports.up = async function up(knex) {
  // On MySQL and MariaDB the table takes the collation of the application's tables already there.
  const { migrateInExistingCollation } = await import("@jskit-ai/database-runtime/server/tableCollationMigrations");
  await migrateInExistingCollation(knex, {
    migration: "realtime_deliveries.cjs",
    up: createDeliveries,
    tables: [DELIVERIES_TABLE],
    referenceTables: ["users", "knex_migrations"]
  });
  await createDeliveries(knex);
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(DELIVERIES_TABLE);
};
