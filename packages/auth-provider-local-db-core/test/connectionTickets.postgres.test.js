import { connectionTicketCases } from "./support/connectionTicketCases.js";
import { POSTGRES_ELSEWHERE, openPostgresLocalAuth } from "./support/postgresLocalAuth.js";

connectionTicketCases(openPostgresLocalAuth, { database: true, skip: POSTGRES_ELSEWHERE });
