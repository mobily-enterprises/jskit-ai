import { openPostgresLocalAuth } from "./support/postgresLocalAuth.js";
import { signInAttemptCases } from "./support/signInAttemptCases.js";
import { skipUnlessDialect } from "@jskit-ai/database-runtime/server/testDatabases";

signInAttemptCases(openPostgresLocalAuth, { database: true, skip: skipUnlessDialect("pg", process.env) });
