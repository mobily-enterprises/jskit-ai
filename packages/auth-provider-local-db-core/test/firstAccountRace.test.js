import { openSqliteLocalAuth } from "./support/localAuthRuntime.js";
import { firstAccountRaceCases } from "./support/firstAccountRaceCases.js";

firstAccountRaceCases((context) => openSqliteLocalAuth(context), { oneWriter: true });
