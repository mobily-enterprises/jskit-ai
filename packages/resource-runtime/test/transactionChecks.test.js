import test, { after } from "node:test";
import { createPackageTestKnex } from "../src/test/index.js";
import { transactionChecksCases } from "./support/transactionChecksCases.js";
import { createTables } from "./support/transactionChecksFixture.js";

// SQLite in memory, or on a DB_CLIENT=pg or mysql2 run a schema or database of its own (see createPackageTestKnex),
// made with its tables once, as the file loads, outside every test's time limit (Node bills a top-level before hook to
// the first test); each test resets the rows. Making a database and its tables (nine DDL statements) for each test
// took 5.4 s of the first test's 8.6 s on a busy MariaDB server, 86 ms of it CPU.
const cleanups = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});
const knex = await createPackageTestKnex({ after: (cleanup) => cleanups.push(cleanup) }, { environment: process.env });
await createTables(knex);
for (const [name, run] of transactionChecksCases(() => knex)) {
  test(name, run);
}
