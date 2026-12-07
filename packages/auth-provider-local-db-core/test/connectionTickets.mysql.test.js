import { connectionTicketCases } from "./support/connectionTicketCases.js";
import { openLocalAuthDatabase } from "./support/mysqlLocalAuth.js";

connectionTicketCases(openLocalAuthDatabase, { database: true });
