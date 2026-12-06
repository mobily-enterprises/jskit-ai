import { workspaceInviteAssistantOutput } from "../../shared/resources/workspaceAssistantOutputs.js";
import { composeSchemaDefinitions } from "@jskit-ai/kernel/shared/validators";
import { jsonApiResultValue } from "@jskit-ai/http-runtime/shared";
import { resolveWorkspace } from "../support/resolveWorkspace.js";
import { resolveActionUser } from "@jskit-ai/users-core/server/resolveActionUser";
import { workspaceMembersContract } from "../../shared/resources/workspaceMembersResource.js";
import {
  createInviteRecipientBootstrapAudience,
  createInvitationReceivedEvent,
  createWorkspaceEntityAndBootstrapEvents
} from "../common/support/realtimeServiceEvents.js";
import { workspaceSlugParamsValidator } from "../common/validators/routeParamsValidator.js";

const WORKSPACE_MEMBER_CHANGED_EVENTS = createWorkspaceEntityAndBootstrapEvents({
  workspaceEntity: "member",
  workspaceOperation: "updated",
  workspaceRealtimeEvent: "workspace.members.changed"
});

const membersListActionInput = composeSchemaDefinitions([
  workspaceSlugParamsValidator,
  workspaceMembersContract.operations.membersList.query
], {
  mode: "create",
  context: "workspaceMembersActions.membersListActionInput"
});

const invitesListActionInput = composeSchemaDefinitions([
  workspaceSlugParamsValidator,
  workspaceMembersContract.operations.invitesList.query
], {
  mode: "create",
  context: "workspaceMembersActions.invitesListActionInput"
});

const updateMemberRoleActionInput = composeSchemaDefinitions([
  workspaceSlugParamsValidator,
  workspaceMembersContract.operations.updateMemberRole.input
], {
  mode: "create",
  context: "workspaceMembersActions.updateMemberRoleActionInput"
});

const removeMemberActionInput = composeSchemaDefinitions([
  workspaceSlugParamsValidator,
  workspaceMembersContract.operations.removeMember.input
], {
  mode: "create",
  context: "workspaceMembersActions.removeMemberActionInput"
});

const createInviteActionInput = composeSchemaDefinitions([
  workspaceSlugParamsValidator,
  workspaceMembersContract.operations.createInvite.body
], {
  mode: "create",
  context: "workspaceMembersActions.createInviteActionInput"
});

const revokeInviteActionInput = composeSchemaDefinitions([
  workspaceSlugParamsValidator,
  workspaceMembersContract.operations.revokeInvite.input
], {
  mode: "create",
  context: "workspaceMembersActions.revokeInviteActionInput"
});

/** @param {{ workspaceMembersService: import("../types.js").WorkspaceMembersService }} dependencies */
function createWorkspaceMembersActions({ workspaceMembersService }) {
  const inviteRecipientAudience = createInviteRecipientBootstrapAudience({
    inviteRecipientUserIds: workspaceMembersService.inviteRecipientUserIds
  });
  const createdInviteId = ({ result }) => jsonApiResultValue(result).createdInviteId;
  const revokedInviteId = ({ result }) => jsonApiResultValue(result).revokedInviteId;
  const inviteCreatedEvents = Object.freeze([
    ...createWorkspaceEntityAndBootstrapEvents({
      workspaceEntity: "invite",
      workspaceOperation: "created",
      workspaceRealtimeEvent: "workspace.invites.changed",
      bootstrapEntityId: createdInviteId,
      bootstrapAudience: inviteRecipientAudience
    }),
    createInvitationReceivedEvent({ operation: "created", inviteId: createdInviteId, audience: inviteRecipientAudience })
  ]);
  const inviteRevokedEvents = Object.freeze([
    ...createWorkspaceEntityAndBootstrapEvents({
      workspaceEntity: "invite",
      workspaceOperation: "updated",
      workspaceRealtimeEvent: "workspace.invites.changed",
      bootstrapEntityId: revokedInviteId,
      bootstrapAudience: inviteRecipientAudience
    }),
    createInvitationReceivedEvent({ operation: "deleted", inviteId: revokedInviteId, audience: inviteRecipientAudience })
  ]);
  return Object.freeze([
    Object.freeze({
      id: "workspace.roles.list",
      version: 1,
      kind: "query",
      channels: ["api", "automation", "internal"],
      surfaces: ["*"],
      permission: {
        require: "all",
        permissions: ["workspace.roles.view"]
      },
      input: workspaceSlugParamsValidator,
      output: null,
      extensions: {
        assistant: {
          description: "List the active workspace roles and assignable permissions.",
          output: workspaceMembersContract.operations.rolesList.output,
          transformResult: (result) => result.value
        }
      },
      execute: () => workspaceMembersService.listRolesResponse()
    }),
    Object.freeze({
      id: "workspace.members.list",
      version: 1,
      kind: "query",
      channels: ["api", "automation", "internal"],
      surfaces: ["*"],
      permission: {
        require: "all",
        permissions: ["workspace.members.view"]
      },
      input: membersListActionInput,
      output: null,
      extensions: {
        assistant: {
          description: "List members of the active workspace, a page at a time: pass a page's nextCursor as cursor for the next.",
          output: workspaceMembersContract.operations.membersList.output,
          transformResult: (result) => result.value
        }
      },
      execute: (input, context) => workspaceMembersService.listMembersResponse(
        resolveWorkspace(context, input),
        input,
        { context }
      )
    }),
    Object.freeze({
      id: "workspace.member.role.update",
      version: 1,
      kind: "command",
      channels: ["api", "automation", "internal"],
      surfaces: ["*"],
      permission: {
        require: "all",
        permissions: ["workspace.members.manage"]
      },
      input: updateMemberRoleActionInput,
      output: null,
      extensions: {
        assistant: {
          description: "Change a member’s role in the active workspace.",
          output: workspaceMembersContract.operations.updateMemberRole.output,
          transformResult: (result) => result.value
        }
      },
      events: WORKSPACE_MEMBER_CHANGED_EVENTS,
      execute: (input, context) => workspaceMembersService.updateMemberRole(
        resolveWorkspace(context, input),
        input,
        { context }
      )
    }),
    Object.freeze({
      id: "workspace.member.remove",
      version: 1,
      kind: "command",
      channels: ["api", "automation", "internal"],
      surfaces: ["*"],
      permission: {
        require: "all",
        permissions: ["workspace.members.manage"]
      },
      input: removeMemberActionInput,
      output: null,
      extensions: {
        assistant: {
          description: "Remove a member from the active workspace.",
          output: workspaceMembersContract.operations.removeMember.output,
          transformResult: (result) => result.value
        }
      },
      events: WORKSPACE_MEMBER_CHANGED_EVENTS,
      execute: (input, context) => workspaceMembersService.removeMember(
        resolveWorkspace(context, input),
        input,
        { context }
      )
    }),
    Object.freeze({
      id: "workspace.invites.list",
      version: 1,
      kind: "query",
      channels: ["api", "automation", "internal"],
      surfaces: ["*"],
      permission: {
        require: "all",
        permissions: ["workspace.members.view"]
      },
      input: invitesListActionInput,
      output: null,
      extensions: {
        assistant: {
          description: "List invitations for the active workspace without invitation tokens, a page at a time: pass a page's nextCursor as cursor for the next.",
          output: workspaceMembersContract.operations.invitesList.output,
          transformResult: (result) => result.value
        }
      },
      execute: (input, context) => workspaceMembersService.listInvitesResponse(
        resolveWorkspace(context, input),
        input,
        { context }
      )
    }),
    Object.freeze({
      id: "workspace.invite.create",
      version: 1,
      kind: "command",
      channels: ["api", "assistant_tool", "automation", "internal"],
      surfaces: ["*"],
      permission: {
        require: "all",
        permissions: ["workspace.members.invite"]
      },
      input: createInviteActionInput,
      output: null,
      extensions: {
        assistant: {
          description: "Invite a person to the active workspace and report delivery status without exposing invitation links.",
          output: workspaceInviteAssistantOutput,
          transformResult: (result) => ({
            createdInviteId: result.value.createdInviteId,
            invites: result.value.invites.map(({ id, email, roleSid, status, expiresAt }) =>
              ({ id, email, roleSid, status, expiresAt })),
            deliveryStatus: result.value.inviteDelivery.status
          })
        }
      },
      events: inviteCreatedEvents,
      execute: (input, context) => workspaceMembersService.createInvite(
        resolveWorkspace(context, input),
        resolveActionUser(context, input),
        input,
        { context }
      )
    }),
    Object.freeze({
      id: "workspace.invite.revoke",
      version: 1,
      kind: "command",
      channels: ["api", "automation", "internal"],
      surfaces: ["*"],
      permission: {
        require: "all",
        permissions: ["workspace.invites.revoke"]
      },
      input: revokeInviteActionInput,
      output: null,
      extensions: {
        assistant: {
          description: "Revoke an invitation to the active workspace.",
          output: workspaceMembersContract.operations.revokeInvite.output,
          transformResult: (result) => result.value
        }
      },
      events: inviteRevokedEvents,
      execute: (input, context) => workspaceMembersService.revokeInvite(
        resolveWorkspace(context, input),
        input.inviteId,
        { context }
      )
    })
  ]);
}

export { createWorkspaceMembersActions };
