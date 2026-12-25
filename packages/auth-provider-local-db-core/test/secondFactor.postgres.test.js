import { openPostgresLocalAuth } from "./support/postgresLocalAuth.js";
import { secondFactorCases } from "./support/secondFactorCases.js";
import { skipUnlessDialect } from "@jskit-ai/database-runtime/server/testDatabases";

secondFactorCases(openPostgresLocalAuth, { database: true, skip: skipUnlessDialect("pg", process.env) });
