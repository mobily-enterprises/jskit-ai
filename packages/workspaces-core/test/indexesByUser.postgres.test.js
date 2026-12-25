import { skipUnlessDialect } from "@jskit-ai/database-runtime/server/testDatabases";
import { indexesByUserCases, invitesByEmailCases, migrationOrderCases, openPostgres } from "./support/indexesByUserCases.js";

// workspaces_core_indexes_by_user, workspaces_core_person_indexes and workspaces_core_invites_by_email on PostgreSQL.
const skip = skipUnlessDialect("pg", process.env);
indexesByUserCases(openPostgres("ws_by_user"), { dialect: "postgres", skip });
migrationOrderCases(openPostgres("ws_order"), { dialect: "postgres", skip });
invitesByEmailCases(openPostgres("ws_invites"), { dialect: "postgres", skip });
