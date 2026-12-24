import { resolveRequest } from "@jskit-ai/kernel/server/actions/actionContributorHelpers";
import { normalizeLowerText, normalizeObject } from "@jskit-ai/kernel/shared/support/normalize";
import { normalizeSurfaceId } from "@jskit-ai/kernel/shared/surface/registry";
import {
  checkRouteVisibility,
  ROUTE_VISIBILITY_PUBLIC,
  ROUTE_VISIBILITY_WORKSPACE,
  ROUTE_VISIBILITY_WORKSPACE_USER
} from "@jskit-ai/kernel/shared/support/visibility";
import { resolveActionUser } from "@jskit-ai/users-core/server/resolveActionUser";

const WORKSPACE_VISIBILITY_ACTION_CONTEXT_SET = new Set([
  ROUTE_VISIBILITY_WORKSPACE,
  ROUTE_VISIBILITY_WORKSPACE_USER
]);

/**
 * @param {object} dependencies
 * @param {import("../../types.js").WorkspaceDirectoryService} dependencies.workspaceService
 * @param {string[]} dependencies.workspaceMembershipOptionalSurfaceIds The surfaces' normalized ids.
 * @param {string[]} dependencies.workspaceSurfaceIds The surfaces' normalized ids.
 */
function createWorkspaceActionContextContributor({
  workspaceService,
  workspaceMembershipOptionalSurfaceIds,
  workspaceSurfaceIds
}) {
  const contributorId = "workspaces.context";
  const workspaceMembershipOptionalSurfaceIdSet = new Set(workspaceMembershipOptionalSurfaceIds);
  const workspaceSurfaceIdSet = new Set(workspaceSurfaceIds);

  async function contribute({ definition = null, input, context } = {}) {
    const payload = normalizeObject(input);
    if (!Object.hasOwn(payload, "workspaceSlug")) {
      return {};
    }

    const request = resolveRequest(context);
    const actionSurfaces = Array.isArray(definition?.surfaces) ? definition.surfaces : [];
    const hasWorkspaceActionSurface = actionSurfaces.some((surfaceId) => workspaceSurfaceIdSet.has(surfaceId));
    const routeSurfaceId = normalizeSurfaceId(request?.routeOptions?.config?.surface);
    const activeSurfaceId = routeSurfaceId || normalizeSurfaceId(context?.surface);
    const hasWorkspaceSurface = workspaceSurfaceIdSet.has(routeSurfaceId);
    const routeVisibilityInput =
      context?.routeVisibility ?? request?.routeOptions?.config?.visibility ?? ROUTE_VISIBILITY_PUBLIC;
    const routeVisibility = checkRouteVisibility(routeVisibilityInput);
    const hasWorkspaceRouteVisibility = WORKSPACE_VISIBILITY_ACTION_CONTEXT_SET.has(routeVisibility);
    if (!hasWorkspaceActionSurface && !hasWorkspaceRouteVisibility && !hasWorkspaceSurface) {
      return {};
    }

    const resolveOptions = { request };
    if (workspaceMembershipOptionalSurfaceIdSet.has(activeSurfaceId)) {
      resolveOptions.requireMembership = false;
    }

    // A context that already carries this workspace's resolved context, as a member context and a role context do
    // (workspaces.memberContext, workspaces.roleContext), keeps it: a role context's membership is never saved, so no
    // read finds it.
    const carried = context?.requestMeta?.resolvedWorkspaceContext;
    const carriesWorkspace = Boolean(carried?.workspace?.slug) &&
      normalizeLowerText(carried.workspace.slug) === normalizeLowerText(payload.workspaceSlug);
    const resolvedWorkspaceContext = carriesWorkspace
      ? carried
      : await workspaceService.resolveWorkspaceContextForUserBySlug(
        resolveActionUser(context, payload),
        payload.workspaceSlug,
        resolveOptions
      );

    const contribution = {
      requestMeta: {
        resolvedWorkspaceContext
      }
    };

    const fillsMembership = !context?.membership;
    const fillsPermissions = !Array.isArray(context?.permissions) || context.permissions.length < 1;
    if (!context?.workspace) {
      contribution.workspace = resolvedWorkspaceContext.workspace;
    } else if ((fillsMembership || fillsPermissions) &&
      String(context.workspace.id ?? "") !== String(resolvedWorkspaceContext.workspace?.id ?? "")) {
      // The membership and permissions read here are the resolved workspace's: beside another workspace they would
      // authorize work scoped to that one.
      throw new TypeError(
        `An action's context carries workspace ${String(context.workspace.id)} without its membership and permissions, ` +
          `and its input names workspace ${String(resolvedWorkspaceContext.workspace?.id)} ` +
          `(${String(payload.workspaceSlug)}): give the context that workspace's membership and permissions too ` +
          "(workspaces.core's memberContext or roleContext), or none of the three."
      );
    }
    if (fillsMembership) {
      contribution.membership = resolvedWorkspaceContext.membership;
    }
    if (fillsPermissions) {
      contribution.permissions = resolvedWorkspaceContext.permissions;
    }

    return contribution;
  }

  return Object.freeze({
    contributorId,
    contribute
  });
}

export { createWorkspaceActionContextContributor };
