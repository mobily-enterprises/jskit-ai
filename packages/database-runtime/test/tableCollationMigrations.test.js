import assert from "node:assert/strict";
import test from "node:test";
import { migrateInExistingCollation } from "../src/server/tableCollationMigrations.js";

// A MySQL Knex double whose information_schema answers the reference table in the collation the test gives, and
// which records any statement beyond those reads. The real refusals and conversions run on MariaDB in
// tableCollationMigrations.mysql.test.js; no real server answers a collation name this refusal guards against.
function mysqlKnexAnswering(collation) {
  const statements = [];
  function builder(table) {
    const query = {
      whereRaw: () => query,
      where: () => query,
      whereNotNull: () => query,
      whereIn: () => query,
      select: async () => (table === "information_schema.TABLES" ? [{ tableName: "parents", collation }] : []),
      distinct: async () => []
    };
    return query;
  }
  const knex = Object.assign(builder, {
    client: { config: { client: "mysql2" } },
    raw: async (sql) => { statements.push(sql); return [[]]; }
  });
  Object.defineProperty(knex, "schema", {
    get() {
      statements.push("schema");
      return { hasTable: async () => false };
    }
  });
  return { knex, statements };
}

test("a collation name information_schema answers that is not a plain name is refused before any SQL is written with it", async () => {
  for (const collation of ["utf8mb4_general_ci; DROP TABLE parents", "utf8mb4 general", "Utf8mb4_General_ci", "_ci", ""]) {
    const { knex, statements } = mysqlKnexAnswering(collation);
    let ran = false;
    await assert.rejects(
      migrateInExistingCollation(knex, {
        migration: "children.cjs",
        up: async () => { ran = true; },
        tables: ["children"],
        referenceTables: ["parents"]
      }),
      { message: `Unexpected collation name ${JSON.stringify(collation)} in information_schema.` }
    );
    assert.deepEqual([ran, statements], [false, []], collation);
  }
});
