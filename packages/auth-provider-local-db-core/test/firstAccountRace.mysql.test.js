import { openLocalAuthDatabase } from "./support/mysqlLocalAuth.js";
import { firstAccountRaceCases } from "./support/firstAccountRaceCases.js";

firstAccountRaceCases(openLocalAuthDatabase, { database: true });
