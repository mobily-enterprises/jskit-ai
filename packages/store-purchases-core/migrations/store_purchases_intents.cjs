const TABLE_NAME = "store_purchase_intents";

exports.up = async function up(knex) {
  if (await knex.schema.hasTable(TABLE_NAME)) return;
  await knex.schema.createTable(TABLE_NAME, (table) => {
    table.bigIncrements("id").unsigned().primary();
    table.bigInteger("user_id").unsigned().notNullable();
    table.string("token", 36).notNullable();
    table.string("subject_id", 200).notNullable();
    table.string("product_id", 120).notNullable();
    table.timestamp("expires_at").notNullable();
    table.timestamp("created_at").notNullable().defaultTo(knex.fn.now());
    table.timestamp("updated_at").notNullable().defaultTo(knex.fn.now());
    table.unique(["token"], { indexName: "uq_store_purchase_intents_token" });
    table.index(["user_id"], "idx_store_purchase_intents_user");
    table.foreign(["user_id"], "fk_store_purchase_intents_user").references(["id"]).inTable("users").onDelete("CASCADE");
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE_NAME);
};
