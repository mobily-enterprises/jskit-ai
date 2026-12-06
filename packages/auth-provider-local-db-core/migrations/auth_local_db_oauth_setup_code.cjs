// The hash of the first account's setup code a provider sign-in started with, kept with its attempt until the
// sign-in ends, so the sign-in can make the app's first account; null for one started without. Never the code.
const OAUTH_ATTEMPTS_TABLE = "auth_local_oauth_attempts";
const COLUMN_NAME = "setup_code_hash";

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn(OAUTH_ATTEMPTS_TABLE, COLUMN_NAME))) {
    await knex.schema.alterTable(OAUTH_ATTEMPTS_TABLE, (table) => {
      table.text(COLUMN_NAME).nullable();
    });
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasColumn(OAUTH_ATTEMPTS_TABLE, COLUMN_NAME)) {
    await knex.schema.alterTable(OAUTH_ATTEMPTS_TABLE, (table) => {
      table.dropColumn(COLUMN_NAME);
    });
  }
};
