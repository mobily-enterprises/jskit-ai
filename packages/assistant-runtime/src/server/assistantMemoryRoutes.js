import { resolveAssistantApiBasePath } from "@jskit-ai/assistant-core/shared";
import { ACTION_READ_ASSISTANT_MEMORY, ACTION_WRITE_ASSISTANT_MEMORY } from "./assistantMemoryActions.js";
import { assistantMemoryWriteBody } from "./assistantMemorySchemas.js";
import { requireWorkspaceAssistantRouteParams, resolveRouteRequestState } from "./support/assistantRouteContext.js";

/**
 * The workspace's assistant memory over HTTP, for the dialog people edit it in: `GET` reads it, and `PUT` saves it
 * whole against the revision read (409 `assistant.memory.stale` when it changed since). Each runs its action on the
 * route's assistant surface, which refuses a surface that does not keep the memory, as the action refuses anyone who is
 * not a member of the workspace.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeRouter} router
 * @param {{ config: Record<string, any>, workspaceScopeSupport: import("./types.js").WorkspaceScopeSupport | null }} options
 */
function registerAssistantMemoryRoutes(router, { config, workspaceScopeSupport }) {
  const routePath = `${resolveAssistantApiBasePath({ requiresWorkspace: true })}/:surfaceId/memory`;
  const params = requireWorkspaceAssistantRouteParams(workspaceScopeSupport);
  const resolveCurrentAppConfig = () => config;

  function memoryRouteState(request) {
    return resolveRouteRequestState(request, { resolveCurrentAppConfig, kind: "runtime", requiresWorkspace: true, workspaceScopeSupport });
  }

  router.register("GET", routePath, {
    auth: "required", visibility: "workspace", params,
    meta: { tags: ["assistant"], summary: "Read the workspace's assistant memory." }
  }, async function assistantMemoryReadRoute(request, reply) {
    const routeState = memoryRouteState(request);
    reply.code(200).send(await request.executeAction({
      actionId: ACTION_READ_ASSISTANT_MEMORY,
      surface: routeState.hostSurfaceId,
      input: { workspaceSlug: routeState.actionInput.workspaceSlug }
    }));
  });

  router.register("PUT", routePath, {
    auth: "required", visibility: "workspace", params, body: assistantMemoryWriteBody,
    meta: { tags: ["assistant"], summary: "Save the workspace's whole assistant memory against the revision read." }
  }, async function assistantMemoryWriteRoute(request, reply) {
    const routeState = memoryRouteState(request);
    reply.code(200).send(await request.executeAction({
      actionId: ACTION_WRITE_ASSISTANT_MEMORY,
      surface: routeState.hostSurfaceId,
      input: { workspaceSlug: routeState.actionInput.workspaceSlug, expectedRevision: request.input.body.expectedRevision,
        text: request.input.body.text }
    }));
  });
}

export { registerAssistantMemoryRoutes };
