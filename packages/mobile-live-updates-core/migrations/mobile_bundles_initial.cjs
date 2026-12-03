const BUNDLES = "mobile_bundles";
const CHANNELS = "mobile_bundle_channels";

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(BUNDLES))) {
    await knex.schema.createTable(BUNDLES, (table) => {
      table.bigIncrements("id").unsigned().primary();
      table.string("channel", 32).notNullable();
      table.string("version", 64).notNullable();
      table.string("version_key", 64).notNullable();
      table.string("min_native_version", 64).notNullable();
      table.string("min_native_key", 64).notNullable();
      table.string("max_native_version", 64).notNullable().defaultTo("");
      table.string("max_native_key", 64).notNullable();
      table.string("sha256", 64).notNullable();
      table.integer("size").notNullable();
      table.text("native_fingerprint").notNullable();
      table.text("manifest").notNullable();
      table.string("signature", 200).notNullable();
      table.string("storage_key", 255).notNullable();
      table.string("status", 16).notNullable();
      table.integer("applied").notNullable().defaultTo(0);
      table.integer("failures").notNullable().defaultTo(0);
      table.timestamp("created_at").notNullable().defaultTo(knex.fn.now());
      table.timestamp("updated_at").notNullable().defaultTo(knex.fn.now());
      table.unique(["channel", "version"], { indexName: "uq_mobile_bundles_channel_version" });
      // The "what is current" query: a channel's active bundles, newest first.
      table.index(["channel", "status", "version_key"], "idx_mobile_bundles_channel_status_version");
    });
  }
  if (!(await knex.schema.hasTable(CHANNELS))) {
    await knex.schema.createTable(CHANNELS, (table) => {
      table.bigIncrements("id").unsigned().primary();
      table.string("channel", 32).notNullable();
      table.string("pinned_version", 64).notNullable().defaultTo("");
      table.boolean("paused").notNullable().defaultTo(false);
      table.timestamp("created_at").notNullable().defaultTo(knex.fn.now());
      table.timestamp("updated_at").notNullable().defaultTo(knex.fn.now());
      table.unique(["channel"], { indexName: "uq_mobile_bundle_channels_channel" });
    });
  }
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(CHANNELS);
  await knex.schema.dropTableIfExists(BUNDLES);
};
