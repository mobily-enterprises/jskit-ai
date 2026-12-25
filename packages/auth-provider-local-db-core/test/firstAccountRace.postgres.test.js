import { openPostgresLocalAuth } from "./support/postgresLocalAuth.js";
import { firstAccountRaceCases } from "./support/firstAccountRaceCases.js";
import { skipUnlessDialect } from "@jskit-ai/database-runtime/server/testDatabases";

firstAccountRaceCases(openPostgresLocalAuth, { database: true, skip: skipUnlessDialect("pg", process.env) });
