const TABLE_NAME = "store_purchase_ledger";
const INDEX_NAME = "idx_store_purchase_ledger_refunds";

// Reconciling an Apple report counts the refunds made in its period, whenever their purchase was, so the ledger is
// read by source, environment and refunded_at, as idx_store_purchase_ledger_period serves purchased_at. Knex runs it
// after store_purchases_ledger.cjs ("." sorts before "_"), so the table exists.
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE_NAME))) return;
  await knex.schema.alterTable(TABLE_NAME, (table) => {
    table.index(["source", "environment", "refunded_at"], INDEX_NAME);
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE_NAME))) return;
  await knex.schema.alterTable(TABLE_NAME, (table) => {
    table.dropIndex(["source", "environment", "refunded_at"], INDEX_NAME);
  });
};
