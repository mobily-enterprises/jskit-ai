import { openPostgres } from "./support/indexesByUserCases.js";
import { transferOwnershipCases } from "./support/transferOwnershipCases.js";
import { skipUnlessDialect } from "@jskit-ai/database-runtime/server/testDatabases";

// workspaces.transferOwnership on PostgreSQL, where two transfers at once wait for each other's row locks.
await transferOwnershipCases(openPostgres("ws_transfer"), { dialect: "postgres", skip: skipUnlessDialect("pg", process.env) });
