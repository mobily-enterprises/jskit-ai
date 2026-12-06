// When the invited person refused an invitation, which then reads "declined", told apart from one the workspace
// withdrew ("revoked"). Null for every other invitation and every refusal made before it, which read "revoked".
const INVITES_TABLE = "workspace_invites";
const COLUMN_NAME = "declined_at";

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn(INVITES_TABLE, COLUMN_NAME))) {
    await knex.schema.alterTable(INVITES_TABLE, (table) => {
      table.timestamp(COLUMN_NAME, { useTz: false }).nullable();
    });
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasColumn(INVITES_TABLE, COLUMN_NAME)) {
    await knex.schema.alterTable(INVITES_TABLE, (table) => {
      table.dropColumn(COLUMN_NAME);
    });
  }
};
