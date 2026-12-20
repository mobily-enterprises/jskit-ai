import { openSqlite } from "./support/indexesByUserCases.js";
import { transferOwnershipCases } from "./support/transferOwnershipCases.js";

// workspaces.transferOwnership on SQLite.
await transferOwnershipCases(openSqlite, { dialect: "sqlite", database: false });
