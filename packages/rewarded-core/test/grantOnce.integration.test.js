import { createPackageTestKnex } from "@jskit-ai/database-runtime/server/testDatabases";
import { grantOnceCases } from "./support/grantOnceCases.js";

// On the run's database (DB_CLIENT): a lettered copy of TEST_DB_NAME on MySQL and MariaDB, a schema of the test's own
// on PostgreSQL, SQLite in memory otherwise.
grantOnceCases((t) => createPackageTestKnex(t, { environment: process.env }));
