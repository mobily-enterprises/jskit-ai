// A waiting registration's 8-character confirmation code (letters and digits) and the browser that made it: the hash
// of the code its email carries (code_hash), the code's wrong guesses (code_failures, dead at five), and the hash of
// the pending-registration handle given to the browser that registered (handle_hash), which a code is typed with. A
// registration from before has "" for both hashes, so it confirms only by its link.
const REGISTRATIONS_TABLE = "auth_local_registrations";
const HASH_MAX_LENGTH = 128;

const COLUMNS = Object.freeze([
  ["handle_hash", (table) => table.string("handle_hash", HASH_MAX_LENGTH).notNullable().defaultTo("")],
  ["code_hash", (table) => table.string("code_hash", HASH_MAX_LENGTH).notNullable().defaultTo("")],
  ["code_failures", (table) => table.integer("code_failures").unsigned().notNullable().defaultTo(0)]
]);

exports.up = async function up(knex) {
  for (const [name, add] of COLUMNS) {
    if (!(await knex.schema.hasColumn(REGISTRATIONS_TABLE, name))) {
      await knex.schema.alterTable(REGISTRATIONS_TABLE, add);
    }
  }
};

exports.down = async function down(knex) {
  for (const [name] of COLUMNS) {
    if (await knex.schema.hasColumn(REGISTRATIONS_TABLE, name)) {
      await knex.schema.alterTable(REGISTRATIONS_TABLE, (table) => {
        table.dropColumn(name);
      });
    }
  }
};
