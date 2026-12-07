import { openSqliteLocalAuth } from "./support/localAuthRuntime.js";
import { signInAttemptCases } from "./support/signInAttemptCases.js";

signInAttemptCases((context) => openSqliteLocalAuth(context));
