const TABLE_NAME = "push_devices";

exports.up = async function up(knex) {
  if (await knex.schema.hasTable(TABLE_NAME)) {
    return;
  }
  await knex.schema.createTable(TABLE_NAME, (table) => {
    table.bigIncrements("id").unsigned().primary();
    table.bigInteger("user_id").unsigned().notNullable();
    table.string("kind", 16).notNullable();
    table.text("token").notNullable();
    table.string("token_hash", 64).notNullable();
    table.string("p256dh", 255).nullable();
    table.string("auth", 255).nullable();
    table.string("app_id", 255).nullable();
    table.string("environment", 16).nullable();
    table.string("label", 120).nullable();
    table.integer("failures").notNullable().defaultTo(0);
    table.timestamp("last_seen_at").nullable();
    table.timestamp("created_at").notNullable().defaultTo(knex.fn.now());
    table.timestamp("updated_at").notNullable().defaultTo(knex.fn.now());
    table.unique(["kind", "token_hash"], { indexName: "uq_push_devices_kind_token" });
    table.index(["user_id", "created_at"], "idx_push_devices_user_created");
    table.foreign(["user_id"], "fk_push_devices_user").references(["id"]).inTable("users").onDelete("CASCADE");
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE_NAME);
};
