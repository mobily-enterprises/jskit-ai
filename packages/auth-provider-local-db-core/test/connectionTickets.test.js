import { connectionTicketCases } from "./support/connectionTicketCases.js";
import { openSqliteLocalAuth } from "./support/localAuthRuntime.js";

connectionTicketCases((context) => openSqliteLocalAuth(context));
