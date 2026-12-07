import { POSTGRES_ELSEWHERE, openPostgresLocalAuth } from "./support/postgresLocalAuth.js";
import { firstAccountRaceCases } from "./support/firstAccountRaceCases.js";

firstAccountRaceCases(openPostgresLocalAuth, { database: true, skip: POSTGRES_ELSEWHERE });
