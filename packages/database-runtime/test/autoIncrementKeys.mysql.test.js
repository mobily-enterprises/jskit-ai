import assert from "node:assert/strict";
import test from "node:test";
import knexFactory from "knex";
import { requireTestDatabase } from "../src/server/testDatabases.js";
import * as snapshots from "../src/server/testDatabaseSnapshots.js";

// A restore reads which tables are keyed by an auto-increment id and have no trigger from information_schema. MariaDB
// narrows such a read to one database only by a constant schema (TRIGGERS by EVENT_OBJECT_SCHEMA): a subquery that
// compares its schema to the outer row's reads STATISTICS and TRIGGERS for every database on the server, which took
// each restore 80 s on a server with many databases.
test("a restore's information_schema read of auto-increment keys scans one database, never all of them", async (context) => {
  const knex = knexFactory({ client: "mysql2", connection: { host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER, password: process.env.DB_PASSWORD } });
  context.after(() => knex.destroy());
  const database = requireTestDatabase(process.env);
  const sql = snapshots.MYSQL_AUTO_INCREMENT_KEYS;
  const [plan] = await knex.raw(`EXPLAIN ${sql}`, sql.split("?").slice(1).map(() => database));
  const scanned = plan.map((row) => `${row.table}: ${row.Extra}`);
  // COLUMNS, STATISTICS and TRIGGERS, each read once.
  assert.equal(scanned.length, 3, scanned.join("\n"));
  assert.deepEqual(scanned.filter((line) => /Scanned all databases/u.test(line)), []);
});
