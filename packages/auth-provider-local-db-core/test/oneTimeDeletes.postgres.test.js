import { POSTGRES_ELSEWHERE, openPostgresLocalAuth } from "./support/postgresLocalAuth.js";
import { oneTimeDeleteCases } from "./support/oneTimeDeleteCases.js";

oneTimeDeleteCases(openPostgresLocalAuth, { database: true, skip: POSTGRES_ELSEWHERE });
