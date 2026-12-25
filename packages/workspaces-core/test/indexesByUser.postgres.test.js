import { indexesByUserCases, invitesByEmailCases, migrationOrderCases, openPostgres } from "./support/indexesByUserCases.js";
import { skipUnlessDialect } from "@jskit-ai/database-runtime/server/testDatabases";

// workspaces_core_indexes_by_user, workspaces_core_person_indexes and workspaces_core_invites_by_email on PostgreSQL.
indexesByUserCases(openPostgres("ws_by_user"), { dialect: "postgres", skip: skipUnlessDialect("pg", process.env) });
migrationOrderCases(openPostgres("ws_order"), { dialect: "postgres", skip: skipUnlessDialect("pg", process.env) });
invitesByEmailCases(openPostgres("ws_invites"), { dialect: "postgres", skip: skipUnlessDialect("pg", process.env) });
