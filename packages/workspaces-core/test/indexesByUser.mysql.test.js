import { indexesByUserCases, invitesByEmailCases, migrationOrderCases, openMysql } from "./support/indexesByUserCases.js";

// workspaces_core_indexes_by_user and workspaces_core_person_indexes on MariaDB/MySQL, whose foreign keys' own indexes
// serve these reads, and workspaces_core_invites_by_email, whose index no foreign key gives.
indexesByUserCases(openMysql(), { dialect: "mysql" });
migrationOrderCases(openMysql(), { dialect: "mysql" });
invitesByEmailCases(openMysql(), { dialect: "mysql" });
