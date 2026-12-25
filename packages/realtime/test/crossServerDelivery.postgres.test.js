import { createPackageTestKnex, skipUnlessDialect } from "@jskit-ai/database-runtime/server/testDatabases";
import { crossServerDeliveryCases } from "./support/crossServerDeliveryCases.js";

// Two servers sharing one PostgreSQL database (a schema of the test's own in TEST_DB_NAME), woken by NOTIFY.

crossServerDeliveryCases((context) => createPackageTestKnex(context, { environment: { ...process.env, DB_CLIENT: "pg" } }),
  { skip: skipUnlessDialect("pg", process.env), notifies: true });
