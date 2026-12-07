// The counts of routes' rateLimit that every server of an application shares (rateLimits.js): one row per route and
// client address, its key a SHA-256 digest in hex, holding the hits of its current window and when that window ends,
// in milliseconds since the epoch. The index on expires_at_ms lets the cleanup delete the windows that ended without
// reading the others.
const RATE_LIMITS_TABLE = "http_rate_limits";

async function createRateLimits(knex) {
  if (!(await knex.schema.hasTable(RATE_LIMITS_TABLE))) {
    await knex.schema.createTable(RATE_LIMITS_TABLE, (table) => {
      table.string("bucket", 64).primary();
      table.integer("hits").notNullable();
      table.bigInteger("expires_at_ms").notNullable().index("http_rate_limits_expires_at_ms_index");
    });
  }
}

exports.up = async function up(knex) {
  // The table joins no other and holds only ASCII, so on MySQL and MariaDB it takes the collation of the migration
  // ledger, the one table every migrated database holds.
  const { migrateInExistingCollation } = await import("@jskit-ai/database-runtime/server/tableCollationMigrations");
  await migrateInExistingCollation(knex, {
    migration: "database_runtime_http_rate_limits.cjs",
    up: createRateLimits,
    tables: [RATE_LIMITS_TABLE],
    referenceTables: ["knex_migrations"]
  });
  await createRateLimits(knex);
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(RATE_LIMITS_TABLE);
};
