// Knex sorts this file just before push_settings_initial.cjs ("-" sorts before "."), so it runs first on every
// database that has not run it. It runs that released migration with each table it creates in the collation of
// users, or of the next table listed that exists, instead of the database's default, and repairs a table that
// default left: see migrateInExistingCollation. The released migration then finds its tables in place.
const released = require("./push_settings_initial.cjs");

exports.up = async function up(knex) {
  const { migrateInExistingCollation } = await import("@jskit-ai/database-runtime/server/tableCollationMigrations");
  await migrateInExistingCollation(knex, {
    migration: "push_settings_initial.cjs",
    up: released.up,
    tables: ["push_settings"],
    referenceTables: ["users", "auth_local_users"],
    foreignKeys: [
      { tableName: "push_settings", columnName: "user_id", parentTable: "users",
        name: "fk_push_settings_user", onDelete: "CASCADE" }
    ]
  });
};

// The released migration's down drops its tables.
exports.down = async function down() {};
