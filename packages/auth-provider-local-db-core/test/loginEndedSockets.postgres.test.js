import { POSTGRES_ELSEWHERE, openPostgresLocalAuth } from "./support/postgresLocalAuth.js";
import { loginEndedSocketsCases } from "./support/loginEndedSocketsCases.js";

// Two servers sharing one PostgreSQL database (a schema of the test's own in TEST_DB_NAME), woken by NOTIFY.
loginEndedSocketsCases(async (context) => (await openPostgresLocalAuth(context, "ended")).knex, { skip: POSTGRES_ELSEWHERE });
