// ix_workspace_invites_email_status: workspace_invites (email, status), the index a person's pending invitations are
// read through. Every bootstrap and GET /api/workspace/invitations/pending read them by the person's address across
// all workspaces (workspaceInvitesRepository.listPendingByEmail), so without it each read scans every invitation ever
// sent. No foreign key covers email, on MySQL and MariaDB either, so it is made on every dialect.
//
// It runs after workspaces_core_initial (Knex runs a directory's migrations in file name order), and it is idempotent:
// it adds the index only when it is missing, and takes it back only when it is there.
const TABLE = "workspace_invites";
const INDEX = "ix_workspace_invites_email_status";

async function hasIndex(knex) {
  const client = String(knex.client.config.client);
  if (/mysql|maria/iu.test(client)) {
    const [rows] = await knex.raw(
      "select 1 from information_schema.statistics where table_schema = database() and table_name = ? and index_name = ? limit 1",
      [TABLE, INDEX]
    );
    return rows.length > 0;
  }
  if (/^pg$|postgres/iu.test(client)) {
    const { rows } = await knex.raw(
      "select 1 from pg_indexes where schemaname = current_schema() and tablename = ? and indexname = ? limit 1",
      [TABLE, INDEX]
    );
    return rows.length > 0;
  }
  const rows = await knex.raw("select 1 from sqlite_master where type = 'index' and tbl_name = ? and name = ? limit 1", [TABLE, INDEX]);
  return rows.length > 0;
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE)) || (await hasIndex(knex))) return;
  await knex.schema.alterTable(TABLE, (table) => {
    table.index(["email", "status"], INDEX);
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE)) || !(await hasIndex(knex))) return;
  await knex.schema.alterTable(TABLE, (table) => {
    table.dropIndex(["email", "status"], INDEX);
  });
};
