import { connectionTicketCases } from "./support/connectionTicketCases.js";
import { openPostgresLocalAuth } from "./support/postgresLocalAuth.js";
import { skipUnlessDialect } from "@jskit-ai/database-runtime/server/testDatabases";

connectionTicketCases(openPostgresLocalAuth, { database: true, skip: skipUnlessDialect("pg", process.env) });
