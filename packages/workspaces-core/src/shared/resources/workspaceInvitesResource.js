import { normalizeLowerText, normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { defineTableResource } from "@jskit-ai/resource-core/shared/tableResource";

// The workspace_invites table.
// How long the workspace's invite list keeps showing a declined invitation, with includeDeclined.
const DECLINED_LISTED_FOR_MS = 30 * 24 * 60 * 60 * 1000;

// Still open at `at`: no expiry, or one after it. Nothing marks an invitation expired as its time passes, so the lists
// read this instead of trusting a pending status alone.
function openAt(query, at, { column, value }) {
  query.where((open) => open.whereNull(column("expiresAt")).orWhere(column("expiresAt"), ">", value("expiresAt", at)));
}

// What the workspace's invite list shows with includeDeclined at `at`: the open pending invitations, and those the
// invited person declined in the 30 days before it.
function listedWithDeclinedAt(query, at, { column, value }) {
  const since = new Date(Date.parse(at) - DECLINED_LISTED_FOR_MS).toISOString();
  query.where((listed) => listed
    .where((pending) => {
      pending.where(column("status"), "pending");
      openAt(pending, at, { column, value });
    })
    .orWhere((declined) => declined.where(column("status"), "declined").where(column("declinedAt"), ">=", value("declinedAt", since))));
}

const workspaceInvitesResource = defineTableResource({
  name: "workspaceInvites",
  tableName: "workspace_invites",
  ownership: "public",
  foreignKeys: [
    { columns: ["workspaceId"], referencedTableName: "workspaces" },
    { columns: ["invitedByUserId"], referencedTableName: "users" }
  ],
  searchSchema: {
    workspace: { type: "id", actualField: "workspace_id", filterOperator: "=" },
    email: { type: "string", actualField: "email", filterOperator: "=" },
    status: { type: "string", actualField: "status", filterOperator: "=" },
    tokenHash: { type: "string", actualField: "token_hash", filterOperator: "=" },
    openAt: { type: "dateTime", applyFilter: openAt },
    listedWithDeclinedAt: { type: "dateTime", applyFilter: listedWithDeclinedAt }
  },
  schema: {
    workspaceId: {
      type: "id",
      required: true,
      search: true,
      belongsTo: "workspaces",
      as: "workspace"
    },
    email: {
      type: "string",
      required: true,
      max: 255,
      search: true,
      setter: (value) => normalizeLowerText(value)
    },
    roleSid: {
      type: "string",
      max: 64,
      defaultTo: "member",
      search: true,
      storage: { column: "role_sid" },
      setter: (value) => normalizeLowerText(value)
    },
    status: {
      type: "string",
      max: 64,
      defaultTo: "pending",
      search: true,
      setter: (value) => normalizeLowerText(value)
    },
    tokenHash: {
      type: "string",
      required: true,
      max: 255,
      search: true,
      storage: { column: "token_hash" },
      setter: (value) => normalizeText(value)
    },
    invitedByUserId: {
      type: "id",
      nullable: true,
      belongsTo: "userProfiles",
      as: "invitedByUser",
      storage: { column: "invited_by_user_id" }
    },
    expiresAt: {
      type: "dateTime",
      nullable: true,
      storage: {
        column: "expires_at",
        writeSerializer: "datetime-utc"
      }
    },
    acceptedAt: {
      type: "dateTime",
      nullable: true,
      storage: {
        column: "accepted_at",
        writeSerializer: "datetime-utc"
      }
    },
    revokedAt: {
      type: "dateTime",
      nullable: true,
      storage: {
        column: "revoked_at",
        writeSerializer: "datetime-utc"
      }
    },
    declinedAt: {
      type: "dateTime",
      nullable: true,
      storage: {
        column: "declined_at",
        writeSerializer: "datetime-utc"
      }
    },
    createdAt: {
      type: "dateTime",
      storage: {
        column: "created_at",
        writeSerializer: "datetime-utc"
      }
    },
    updatedAt: {
      type: "dateTime",
      storage: {
        column: "updated_at",
        writeSerializer: "datetime-utc"
      }
    }
  }
});

export { workspaceInvitesResource };
