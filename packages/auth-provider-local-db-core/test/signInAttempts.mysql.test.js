import { openLocalAuthDatabase } from "./support/mysqlLocalAuth.js";
import { signInAttemptCases } from "./support/signInAttemptCases.js";

signInAttemptCases(openLocalAuthDatabase, { database: true });
