// One active signing key, kept by the database: `active_slot` is "active" on the active key and empty on every other
// key, under a unique index, so two servers that each find no active key, or rotate at once, cannot both make one.
// MySQL and MariaDB have no partial index; a unique index over a column empty on every other key works the same on
// them, PostgreSQL and SQLite, as each allows any number of empty values. The column takes the table's collation.
const SIGNING_KEYS = "oidc_issuer_signing_keys";
const ACTIVE_SLOT_INDEX = "uq_oidc_issuer_signing_keys_active_slot";
/** As RETIRE_GRACE_SECONDS in src/server/signingKeys.js: an ID token's hour, and one more. */
const RETIRE_GRACE_MS = (3600 + 3600) * 1000;

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn(SIGNING_KEYS, "active_slot"))) {
    await knex.schema.alterTable(SIGNING_KEYS, (table) => {
      table.string("active_slot", 16).nullable();
      table.unique(["active_slot"], ACTIVE_SLOT_INDEX);
    });
  }
  if (await knex(SIGNING_KEYS).where({ active_slot: "active" }).first()) return;
  // Servers that started at once may have left more than one active key: the newest keeps signing, and the others
  // retire as a rotation retires a key, still verifying the tokens they signed.
  const [newest, ...others] = await knex(SIGNING_KEYS).where({ state: "active" }).orderBy("created_at", "desc").orderBy("kid");
  if (others.length) {
    await knex(SIGNING_KEYS).whereIn("kid", others.map((row) => row.kid))
      .update({ state: "retiring", retire_after: new Date(Date.now() + RETIRE_GRACE_MS) });
  }
  if (newest) await knex(SIGNING_KEYS).where({ kid: newest.kid }).update({ active_slot: "active" });
};

exports.down = async function down(knex) {
  await knex.schema.alterTable(SIGNING_KEYS, (table) => {
    table.dropUnique(["active_slot"], ACTIVE_SLOT_INDEX);
    table.dropColumn("active_slot");
  });
};
