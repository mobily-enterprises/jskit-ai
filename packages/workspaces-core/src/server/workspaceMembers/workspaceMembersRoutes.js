import { createJsonApiResourceRouteContract } from "@jskit-ai/http-runtime/shared/validators/jsonApiRouteTransport";
import {
  WORKSPACE_INVITES_TRANSPORT,
  WORKSPACE_INVITE_CREATE_TRANSPORT,
  WORKSPACE_MEMBERS_TRANSPORT,
  WORKSPACE_MEMBER_ROLE_UPDATE_TRANSPORT,
  WORKSPACE_ROLE_CATALOG_TRANSPORT
} from "../../shared/jsonApiTransports.js";
import { workspaceMembersContract } from "../../shared/resources/workspaceMembersResource.js";
import { resolveWorkspaceRecordId } from "../common/support/workspaceRecordId.js";
import { resolveWorkspaceRoutePath } from "../support/workspaceRoutePaths.js";
import {
  routeParamsValidator,
  workspaceSlugParamsValidator
} from "../common/validators/routeParamsValidator.js";
import { resolveDefaultWorkspaceRouteSurfaceIdFromAppConfig } from "../support/workspaceActionSurfaces.js";

/**
 * A members or invites list request's action input: its workspace, and the query fields it names (the cursor and
 * limit, and the invites list's includeDeclined), each only when sent. An action's input refuses a field that is
 * present but undefined, so naming an absent one refused every first page with 400.
 * @param {{ params: { workspaceSlug: string }, query: Record<string, unknown> }} input The request's input.
 * @param {string[]} [queryFields] The query fields the list's action takes.
 */
function listPageActionInput({ params, query }, queryFields = ["cursor", "limit"]) {
  const input = { workspaceSlug: params.workspaceSlug };
  for (const field of queryFields) {
    if (Object.hasOwn(query, field)) {
      input[field] = query[field];
    }
  }
  return input;
}

/**
 * @param {import("@jskit-ai/kernel/server/types").RuntimeRouter} router
 * @param {{ config: import("@jskit-ai/kernel/server/types").RuntimeConfig, workspaceInvitationsEnabled: boolean }} options
 */
function registerWorkspaceMembersRoutes(router, { config, workspaceInvitationsEnabled }) {
  const workspaceRouteSurfaceId = resolveDefaultWorkspaceRouteSurfaceIdFromAppConfig(config);

  router.register(
    "GET",
    resolveWorkspaceRoutePath("/roles"),
    {
      auth: "required",
      actionId: "workspace.roles.list",
      surface: workspaceRouteSurfaceId,
      visibility: "workspace",
      contextPolicy: "required",
      meta: {
        tags: ["workspace"],
        summary: "Get workspace role catalog by workspace slug"
      },
      params: workspaceSlugParamsValidator,
      ...createJsonApiResourceRouteContract({
        ...WORKSPACE_ROLE_CATALOG_TRANSPORT,
        output: workspaceMembersContract.operations.rolesList.output,
        outputKind: "record",
        getRecordId: resolveWorkspaceRecordId
      })
    },
    async function (request, reply) {
      const response = await request.executeAction({
        actionId: "workspace.roles.list",
        input: {
          workspaceSlug: request.input.params.workspaceSlug
        }
      });
      reply.code(200).send(response);
    }
  );

  router.register(
    "GET",
    resolveWorkspaceRoutePath("/members"),
    {
      auth: "required",
      actionId: "workspace.members.list",
      surface: workspaceRouteSurfaceId,
      visibility: "workspace",
      contextPolicy: "required",
      meta: {
        tags: ["workspace"],
        summary: "List members by workspace slug"
      },
      params: workspaceSlugParamsValidator,
      ...createJsonApiResourceRouteContract({
        ...WORKSPACE_MEMBERS_TRANSPORT,
        query: workspaceMembersContract.operations.membersList.query,
        output: workspaceMembersContract.operations.membersList.output,
        outputKind: "record",
        getRecordId: resolveWorkspaceRecordId
      })
    },
    async function (request, reply) {
      const response = await request.executeAction({
        actionId: "workspace.members.list",
        input: listPageActionInput(request.input)
      });
      reply.code(200).send(response);
    }
  );

  router.register(
    "PATCH",
    resolveWorkspaceRoutePath("/members/:memberUserId/role"),
    {
      auth: "required",
      actionId: "workspace.member.role.update",
      surface: workspaceRouteSurfaceId,
      visibility: "workspace",
      contextPolicy: "required",
      meta: {
        tags: ["workspace"],
        summary: "Update workspace member role by workspace slug"
      },
      params: routeParamsValidator,
      ...createJsonApiResourceRouteContract({
        ...WORKSPACE_MEMBER_ROLE_UPDATE_TRANSPORT,
        body: workspaceMembersContract.operations.updateMemberRole.body,
        output: workspaceMembersContract.operations.updateMemberRole.output,
        outputKind: "record",
        getRecordId: resolveWorkspaceRecordId,
        includeValidation400: true
      })
    },
    async function (request, reply) {
      const response = await request.executeAction({
        actionId: "workspace.member.role.update",
        input: {
          workspaceSlug: request.input.params.workspaceSlug,
          memberUserId: request.input.params.memberUserId,
          roleSid: request.input.body.roleSid
        }
      });
      reply.code(200).send(response);
    }
  );

  router.register(
    "DELETE",
    resolveWorkspaceRoutePath("/members/:memberUserId"),
    {
      auth: "required",
      actionId: "workspace.member.remove",
      surface: workspaceRouteSurfaceId,
      visibility: "workspace",
      contextPolicy: "required",
      meta: {
        tags: ["workspace"],
        summary: "Remove workspace member by workspace slug"
      },
      params: routeParamsValidator,
      ...createJsonApiResourceRouteContract({
        ...WORKSPACE_MEMBERS_TRANSPORT,
        output: workspaceMembersContract.operations.removeMember.output,
        outputKind: "record",
        getRecordId: resolveWorkspaceRecordId
      })
    },
    async function (request, reply) {
      const response = await request.executeAction({
        actionId: "workspace.member.remove",
        input: {
          workspaceSlug: request.input.params.workspaceSlug,
          memberUserId: request.input.params.memberUserId
        }
      });
      reply.code(200).send(response);
    }
  );

  if (workspaceInvitationsEnabled) {
    router.register(
      "GET",
      resolveWorkspaceRoutePath("/invites"),
      {
        auth: "required",
        actionId: "workspace.invites.list",
        surface: workspaceRouteSurfaceId,
        visibility: "workspace",
        contextPolicy: "required",
        meta: {
          tags: ["workspace"],
          summary: "List workspace invites by workspace slug"
        },
        params: workspaceSlugParamsValidator,
        ...createJsonApiResourceRouteContract({
          ...WORKSPACE_INVITES_TRANSPORT,
          query: workspaceMembersContract.operations.invitesList.query,
          output: workspaceMembersContract.operations.invitesList.output,
          outputKind: "record",
          getRecordId: resolveWorkspaceRecordId
        })
      },
      async function (request, reply) {
        const response = await request.executeAction({
          actionId: "workspace.invites.list",
          input: listPageActionInput(request.input, ["cursor", "limit", "includeDeclined"])
        });
        reply.code(200).send(response);
      }
    );

    router.register(
      "POST",
      resolveWorkspaceRoutePath("/invites"),
      {
        auth: "required",
        actionId: "workspace.invite.create",
        surface: workspaceRouteSurfaceId,
        visibility: "workspace",
        contextPolicy: "required",
        meta: {
          tags: ["workspace"],
          summary: "Create workspace invite by workspace slug"
        },
        params: workspaceSlugParamsValidator,
        ...createJsonApiResourceRouteContract({
          ...WORKSPACE_INVITE_CREATE_TRANSPORT,
          body: workspaceMembersContract.operations.createInvite.body,
          output: workspaceMembersContract.operations.createInvite.output,
          outputKind: "record",
          getRecordId: resolveWorkspaceRecordId,
          includeValidation400: true
        })
      },
      async function (request, reply) {
        const response = await request.executeAction({
          actionId: "workspace.invite.create",
          input: {
            workspaceSlug: request.input.params.workspaceSlug,
            email: request.input.body.email,
            roleSid: request.input.body.roleSid
          }
        });
        reply.code(200).send(response);
      }
    );

    router.register(
      "DELETE",
      resolveWorkspaceRoutePath("/invites/:inviteId"),
      {
        auth: "required",
        actionId: "workspace.invite.revoke",
        surface: workspaceRouteSurfaceId,
        visibility: "workspace",
        contextPolicy: "required",
        meta: {
          tags: ["workspace"],
          summary: "Revoke workspace invite by workspace slug"
        },
        params: routeParamsValidator,
        ...createJsonApiResourceRouteContract({
          ...WORKSPACE_INVITES_TRANSPORT,
          output: workspaceMembersContract.operations.revokeInvite.output,
          outputKind: "record",
          getRecordId: resolveWorkspaceRecordId
        })
      },
      async function (request, reply) {
        const response = await request.executeAction({
          actionId: "workspace.invite.revoke",
          input: {
            workspaceSlug: request.input.params.workspaceSlug,
            inviteId: request.input.params.inviteId
          }
        });
        reply.code(200).send(response);
      }
    );
  }
}

export { registerWorkspaceMembersRoutes };
