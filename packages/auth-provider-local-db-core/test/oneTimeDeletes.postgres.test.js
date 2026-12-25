import { openPostgresLocalAuth } from "./support/postgresLocalAuth.js";
import { oneTimeDeleteCases } from "./support/oneTimeDeleteCases.js";
import { skipUnlessDialect } from "@jskit-ai/database-runtime/server/testDatabases";

oneTimeDeleteCases(openPostgresLocalAuth, { database: true, skip: skipUnlessDialect("pg", process.env) });
