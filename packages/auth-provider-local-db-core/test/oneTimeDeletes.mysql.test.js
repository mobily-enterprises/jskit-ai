import { openLocalAuthDatabase } from "./support/mysqlLocalAuth.js";
import { oneTimeDeleteCases } from "./support/oneTimeDeleteCases.js";

oneTimeDeleteCases(openLocalAuthDatabase, { database: true });
