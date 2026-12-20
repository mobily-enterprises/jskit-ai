import { openMysql } from "./support/indexesByUserCases.js";
import { transferOwnershipCases } from "./support/transferOwnershipCases.js";

// workspaces.transferOwnership on MariaDB/MySQL, where two transfers at once wait for each other's row locks.
await transferOwnershipCases(openMysql(), { dialect: "mysql" });
