import { createPackageTestKnex, skipUnlessDialect } from "@jskit-ai/database-runtime/server/testDatabases";
import { twoServerCases } from "./support/twoServerCases.js";

// Two hub servers sharing one PostgreSQL database (a schema of the test's own in TEST_DB_NAME).

twoServerCases((context) => createPackageTestKnex(context, { environment: { ...process.env, DB_CLIENT: "pg" } }),
  { skip: skipUnlessDialect("pg", process.env) });
