// Knex sorts this file just before store_purchases_intents.cjs ("-" sorts before "."), so it runs first on every
// database that has not run it. It runs that released migration with each table it creates in the collation of
// users, or of the next table listed that exists, instead of the database's default, and repairs a table that
// default left: see migrateInExistingCollation. The released migration then finds its tables in place.
const released = require("./store_purchases_intents.cjs");

exports.up = async function up(knex) {
  const { migrateInExistingCollation } = await import("@jskit-ai/database-runtime/server/tableCollationMigrations");
  await migrateInExistingCollation(knex, {
    migration: "store_purchases_intents.cjs",
    up: released.up,
    tables: ["store_purchase_intents"],
    referenceTables: ["users", "auth_local_users"],
    foreignKeys: [
      { tableName: "store_purchase_intents", columnName: "user_id", parentTable: "users",
        name: "fk_store_purchase_intents_user", onDelete: "CASCADE" }
    ]
  });
};

// The released migration's down drops its tables.
exports.down = async function down() {};
