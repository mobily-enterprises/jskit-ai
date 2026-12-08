import { openLocalAuthDatabase } from "./support/mysqlLocalAuth.js";
import { loginEndedSocketsCases } from "./support/loginEndedSocketsCases.js";

// Two servers sharing one MariaDB/MySQL database: a lettered copy of TEST_DB_NAME the test claims.
loginEndedSocketsCases(async (context) => (await openLocalAuthDatabase(context)).knex);
