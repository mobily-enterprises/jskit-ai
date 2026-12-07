const CONNECTION_TICKETS_TABLE = "auth_local_connection_tickets";

// A connection ticket between the request that asked for it and the stream that spends it: the SHA-256 of the ticket,
// what it is for ("events" or "socket"), the asking request's credentials as JSON (a cookie header or a bearer token,
// which can be long) and when it expires, in milliseconds since the epoch (no time zone or driver can shift it), so
// every server sharing the database finds it once.
async function createConnectionTickets(knex) {
  if (!(await knex.schema.hasTable(CONNECTION_TICKETS_TABLE))) {
    await knex.schema.createTable(CONNECTION_TICKETS_TABLE, (table) => {
      table.string("id", 64).primary();
      table.string("purpose", 16).notNullable();
      table.text("credentials").notNullable();
      table.bigInteger("expires_at").notNullable();
      table.index(["expires_at"], "idx_auth_local_connection_tickets_expires");
    });
  }
}

exports.up = async function up(knex) {
  // On MySQL and MariaDB the table takes the collation of local sign-in's tables already there.
  const { migrateInExistingCollation } = await import("@jskit-ai/database-runtime/server/tableCollationMigrations");
  await migrateInExistingCollation(knex, {
    migration: "auth_local_db_sign_in_tickets.cjs",
    up: createConnectionTickets,
    tables: [CONNECTION_TICKETS_TABLE],
    referenceTables: ["auth_local_users", "users"]
  });
  await createConnectionTickets(knex);
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(CONNECTION_TICKETS_TABLE);
};
