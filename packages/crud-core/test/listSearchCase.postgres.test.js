import { createPackageTestKnex } from "@jskit-ai/resource-runtime/test";
import { listSearchCases } from "./support/listSearchCases.js";
import { skipUnlessDialect } from "@jskit-ai/database-runtime/server/testDatabases";

// A like search on PostgreSQL, whose LIKE compares case by case: run with TEST_DB_NAME (and the usual DB_HOST,
// DB_PORT, DB_USER and DB_PASSWORD) naming a PostgreSQL database, and DB_CLIENT unset or pg.
listSearchCases((t) => createPackageTestKnex(t, { environment: { ...process.env, DB_CLIENT: "pg" } }), { skip: skipUnlessDialect("pg", process.env) });
