import { openMigratedSqlite } from "./support/localAuthRuntime.js";
import { loginEndedSocketsCases } from "./support/loginEndedSocketsCases.js";

// Two servers sharing one SQLite database, in memory.
loginEndedSocketsCases((context) => openMigratedSqlite(context));
