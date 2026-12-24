import { POSTGRES_ELSEWHERE, indexesByUserCases, invitesByEmailCases, migrationOrderCases, openPostgres } from "./support/indexesByUserCases.js";

// workspaces_core_indexes_by_user, workspaces_core_person_indexes and workspaces_core_invites_by_email on PostgreSQL.
indexesByUserCases(openPostgres("ws_by_user"), { dialect: "postgres", skip: POSTGRES_ELSEWHERE });
migrationOrderCases(openPostgres("ws_order"), { dialect: "postgres", skip: POSTGRES_ELSEWHERE });
invitesByEmailCases(openPostgres("ws_invites"), { dialect: "postgres", skip: POSTGRES_ELSEWHERE });
