import assert from "node:assert/strict";
import test from "node:test";
import { testDatabaseDefinitions } from "@jskit-ai/database-runtime/server/testDatabases";

// An app's test reads the definitions a PostgreSQL snapshot compares (a partitioned table's entry standing for its
// partitions) through the package's export, never a path inside it.
test("testDatabaseDefinitions() is exported, and refuses a database other than PostgreSQL, naming what it reads", async () => {
  await assert.rejects(
    testDatabaseDefinitions({ client: "mysql2", connection: { host: "127.0.0.1" } }, "app_test"),
    /^Error: testDatabaseDefinitions\(\) reads a PostgreSQL database's tables, views and sequences; this Knex configuration is mysql2\.$/u
  );
});
