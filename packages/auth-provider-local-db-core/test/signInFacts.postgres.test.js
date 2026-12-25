import { openPostgresLocalAuth } from "./support/postgresLocalAuth.js";
import { signInFactsCases } from "./support/signInFactsCases.js";
import { skipUnlessDialect } from "@jskit-ai/database-runtime/server/testDatabases";

signInFactsCases(openPostgresLocalAuth, { database: true, skip: skipUnlessDialect("pg", process.env) });
