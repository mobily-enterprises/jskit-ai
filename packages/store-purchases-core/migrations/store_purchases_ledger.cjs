const TABLE_NAME = "store_purchase_ledger";

// One row per store transaction; its id is `<source>:<environment>:<transactionId>`, so a repeat finds the row that
// exists. Amounts are in milliunits of their currency, as Apple reports a price.
exports.up = async function up(knex) {
  if (await knex.schema.hasTable(TABLE_NAME)) return;
  await knex.schema.createTable(TABLE_NAME, (table) => {
    table.string("id", 255).primary();
    table.string("source", 16).notNullable();
    table.string("environment", 16).notNullable();
    table.string("transaction_id", 200).notNullable();
    table.string("original_transaction_id", 200).nullable();
    table.string("purchase_token", 1000).nullable();
    table.string("purchase_token_hash", 64).nullable();
    table.string("product_id", 120).nullable();
    table.string("store_product_id", 200).notNullable();
    table.string("storefront", 16).nullable();
    table.string("buyer_user_id", 64).nullable();
    table.string("subject_id", 200).nullable();
    table.boolean("attributed").notNullable();
    table.bigInteger("price_milli").nullable();
    table.string("currency", 3).nullable();
    table.string("price_status", 16).notNullable();
    table.decimal("commission_rate", 6, 4).nullable();
    table.bigInteger("commission_milli").nullable();
    table.bigInteger("proceeds_milli").nullable();
    table.string("money_status", 16).notNullable();
    table.timestamp("purchased_at").notNullable();
    table.timestamp("expires_at").nullable();
    table.string("refund_state", 16).nullable();
    table.timestamp("refunded_at").nullable();
    table.string("refund_reason", 64).nullable();
    table.string("grant_reference", 150).nullable();
    table.string("take_back_reference", 150).nullable();
    table.timestamp("acknowledged_at").nullable();
    table.string("report_name", 200).nullable();
    table.string("report_period", 32).nullable();
    table.bigInteger("report_tax_milli").nullable();
    table.bigInteger("report_proceeds_milli").nullable();
    table.string("payout_period", 32).nullable();
    table.timestamp("created_at").notNullable().defaultTo(knex.fn.now());
    table.timestamp("updated_at").notNullable().defaultTo(knex.fn.now());
    table.unique(["source", "environment", "transaction_id"], { indexName: "uq_store_purchase_ledger_transaction" });
    table.index(["purchase_token_hash"], "idx_store_purchase_ledger_token");
    table.index(["source", "environment", "purchased_at"], "idx_store_purchase_ledger_period");
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE_NAME);
};
