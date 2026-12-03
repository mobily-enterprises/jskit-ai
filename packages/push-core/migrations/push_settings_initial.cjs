const TABLE_NAME = "push_settings";

exports.up = async function up(knex) {
  if (await knex.schema.hasTable(TABLE_NAME)) {
    return;
  }
  await knex.schema.createTable(TABLE_NAME, (table) => {
    table.bigIncrements("id").unsigned().primary();
    table.bigInteger("user_id").unsigned().notNullable();
    table.string("kinds_off", 2000).notNullable().defaultTo("");
    table.boolean("show_text").notNullable().defaultTo(true);
    table.string("quiet_from", 5).nullable();
    table.string("quiet_to", 5).nullable();
    table.string("time_zone", 64).nullable();
    table.timestamp("created_at").notNullable().defaultTo(knex.fn.now());
    table.timestamp("updated_at").notNullable().defaultTo(knex.fn.now());
    table.unique(["user_id"], { indexName: "uq_push_settings_user" });
    table.foreign(["user_id"], "fk_push_settings_user").references(["id"]).inTable("users").onDelete("CASCADE");
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE_NAME);
};
