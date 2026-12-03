import { normalizeLowerText } from "@jskit-ai/kernel/shared/support/normalize";
import { RECORD_ID_PATTERN } from "@jskit-ai/kernel/shared/validators";
import { defineTableResource } from "@jskit-ai/resource-core/shared/tableResource";

// The workspace_memberships table.
const workspaceMembershipsResource = defineTableResource({
  name: "workspaceMemberships",
  tableName: "workspace_memberships",
  ownership: "public",
  foreignKeys: [
    { columns: ["workspaceId"], referencedTableName: "workspaces" },
    { columns: ["userId"], referencedTableName: "users" },
    { columns: ["acceptedInviteId"], referencedTableName: "workspace_invites" }
  ],
  searchSchema: {
    workspace: { type: "id", actualField: "workspace_id", filterOperator: "=" },
    user: { type: "id", actualField: "user_id", filterOperator: "=" },
    users: {
      type: "array",
      actualField: "user_id",
      filterOperator: "in",
      items: { type: "string", pattern: RECORD_ID_PATTERN }
    },
    status: { type: "string", actualField: "status", filterOperator: "=" },
    // The memberships of these workspaces, and of everyone but one user: account deletion's owner check.
    workspaces: {
      type: "array",
      actualField: "workspace_id",
      filterOperator: "in",
      items: { type: "string", pattern: RECORD_ID_PATTERN }
    },
    userNot: { type: "id", actualField: "user_id", filterOperator: "!=" }
  },
  schema: {
    workspaceId: {
      type: "id",
      required: true,
      search: true,
      belongsTo: "workspaces",
      as: "workspace"
    },
    userId: {
      type: "id",
      required: true,
      search: true,
      belongsTo: "userProfiles",
      as: "user"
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
      max: 32,
      defaultTo: "active",
      search: true,
      setter: (value) => normalizeLowerText(value)
    },
    // The invitation the member last joined through: its address is the member's invitedEmail when it is not their
    // account's. Null for an owner's membership, one an application added, and one older than the column.
    acceptedInviteId: {
      type: "id",
      nullable: true,
      belongsTo: "workspaceInvites",
      as: "acceptedInvite",
      storage: { column: "accepted_invite_id" }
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

export { workspaceMembershipsResource };
