// Marks the app's first account: true on the account created as the first, null on every other. The unique index
// admits one true, so of two first registrations at once, on one server or two, the later one's insert fails with a
// duplicate entry, its transaction runs again and finds the first account there. Accounts from before keep null:
// an app with an account has its first one already.
const USERS_TABLE = "auth_local_users";
const COLUMN_NAME = "first_account";
const INDEX_NAME = "uq_auth_local_users_first_account";

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn(USERS_TABLE, COLUMN_NAME))) {
    await knex.schema.alterTable(USERS_TABLE, (table) => {
      table.boolean(COLUMN_NAME).nullable();
      table.unique([COLUMN_NAME], INDEX_NAME);
    });
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasColumn(USERS_TABLE, COLUMN_NAME)) {
    await knex.schema.alterTable(USERS_TABLE, (table) => {
      table.dropUnique([COLUMN_NAME], INDEX_NAME);
      table.dropColumn(COLUMN_NAME);
    });
  }
};
