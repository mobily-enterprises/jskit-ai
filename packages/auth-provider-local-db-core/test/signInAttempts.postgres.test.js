import { POSTGRES_ELSEWHERE, openPostgresLocalAuth } from "./support/postgresLocalAuth.js";
import { signInAttemptCases } from "./support/signInAttemptCases.js";

signInAttemptCases(openPostgresLocalAuth, { database: true, skip: POSTGRES_ELSEWHERE });
