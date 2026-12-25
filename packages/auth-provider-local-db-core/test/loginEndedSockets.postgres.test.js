import { openPostgresLocalAuth } from "./support/postgresLocalAuth.js";
import { loginEndedSocketsCases } from "./support/loginEndedSocketsCases.js";
import { skipUnlessDialect } from "@jskit-ai/database-runtime/server/testDatabases";

// Two servers sharing one PostgreSQL database (a schema of the test's own in TEST_DB_NAME), woken by NOTIFY.
loginEndedSocketsCases(async (context) => (await openPostgresLocalAuth(context, "ended")).knex, { skip: skipUnlessDialect("pg", process.env) });
