import { openSqliteLocalAuth } from "./support/localAuthRuntime.js";
import { oneTimeDeleteCases } from "./support/oneTimeDeleteCases.js";

oneTimeDeleteCases((context) => openSqliteLocalAuth(context), { oneWriter: true });
