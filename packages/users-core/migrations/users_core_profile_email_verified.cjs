// Whether the person's sign-in provider says they confirmed their email address: the users-core profile's
// emailVerified, written by the identity sync at each sign-in. A profile made before this column is unconfirmed
// (false) until its next sign-in syncs it.
const USERS_TABLE = "users";
const COLUMN_NAME = "email_verified";

/**
 * @param {import('knex').Knex} knex
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(USERS_TABLE)) || (await knex.schema.hasColumn(USERS_TABLE, COLUMN_NAME))) {
    return;
  }

  await knex.schema.alterTable(USERS_TABLE, (table) => {
    table.boolean(COLUMN_NAME).notNullable().defaultTo(false);
  });
};

/**
 * @param {import('knex').Knex} knex
 */
exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(USERS_TABLE)) || !(await knex.schema.hasColumn(USERS_TABLE, COLUMN_NAME))) {
    return;
  }

  await knex.schema.alterTable(USERS_TABLE, (table) => {
    table.dropColumn(COLUMN_NAME);
  });
};
