import { openPostgresLocalAuth } from "./support/postgresLocalAuth.js";
import { tokenKindCases } from "./support/tokenKindCases.js";
import { skipUnlessDialect } from "@jskit-ai/database-runtime/server/testDatabases";

tokenKindCases(openPostgresLocalAuth, { database: true, skip: skipUnlessDialect("pg", process.env) });
