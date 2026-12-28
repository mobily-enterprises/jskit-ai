import assert from "node:assert/strict";
import test from "node:test";
import { routeParamsValidator, workspaceSlugParamsValidator } from "../src/server/common/validators/routeParamsValidator.js";
import { workspaceMembersContract } from "../src/shared/resources/workspaceMembersResource.js";
import { workspacePendingInvitationsContract } from "../src/shared/resources/workspacePendingInvitationsResource.js";
import { workspaceCrud } from "../src/shared/resources/workspaceResource.js";
import { workspaceSettingsCrud } from "../src/shared/resources/workspaceSettingsResource.js";
import { registerWorkspaceDirectoryRoutes } from "../src/server/workspaceDirectory/workspaceDirectoryRoutes.js";
import { registerWorkspaceMembersRoutes } from "../src/server/workspaceMembers/workspaceMembersRoutes.js";
import { registerWorkspacePendingInvitationsRoutes } from "../src/server/workspacePendingInvitations/workspacePendingInvitationsRoutes.js";
import { registerWorkspaceSettingsRoutes } from "../src/server/workspaceSettings/workspaceSettingsRoutes.js";

function createReplyDouble() {
  return {
    statusCode: 200,
    payload: null,
    redirectedTo: "",
    code(value) {
      this.statusCode = value;
      return this;
    },
    send(value) {
      this.payload = value;
      return this;
    },
    redirect(value) {
      this.redirectedTo = String(value || "");
      return this;
    }
  };
}

function findRoute(routes, { method, path }) {
  return routes.find((route) => route.method === method && route.path === path) || null;
}

// Every route each register function mounts, with invitations on: which of them the feature itself mounts for a tenancy
// mode and invitation policy is featureRuntime.test.js's, which starts it.
async function registerRoutes({ workspaceSelfCreateEnabled = true, config = {} } = {}) {
  const registeredRoutes = [];
  const router = {
    register(method, path, route, handler) {
      registeredRoutes.push({
        ...route,
        method,
        path,
        handler
      });
    }
  };
  registerWorkspaceDirectoryRoutes(router, { config, workspaceSelfCreateEnabled });
  registerWorkspaceSettingsRoutes(router, { config });
  registerWorkspaceMembersRoutes(router, { config, workspaceInvitationsEnabled: true });
  registerWorkspacePendingInvitationsRoutes(router);

  return registeredRoutes;
}

function createActionRequest({ input = {}, executeAction, file = null }) {
  return {
    input,
    executeAction,
    file,
    user: {
      id: 42
    }
  };
}

test("workspace and settings routes attach only shared schema definitions on raw route contracts", async () => {
  const routes = await registerRoutes();

  const workspaceSettings = findRoute(routes, {
    method: "GET",
    path: "/api/w/:workspaceSlug/settings"
  });
  const workspacePatch = findRoute(routes, {
    method: "PATCH",
    path: "/api/w/:workspaceSlug"
  });
  const workspaceSettingsPatch = findRoute(routes, {
    method: "PATCH",
    path: "/api/w/:workspaceSlug/settings"
  });
  const workspaceMemberRole = findRoute(routes, {
    method: "PATCH",
    path: "/api/w/:workspaceSlug/members/:memberUserId/role"
  });
  const workspaceMemberDelete = findRoute(routes, {
    method: "DELETE",
    path: "/api/w/:workspaceSlug/members/:memberUserId"
  });
  const workspaceInviteDelete = findRoute(routes, {
    method: "DELETE",
    path: "/api/w/:workspaceSlug/invites/:inviteId"
  });
  const workspaceInviteResolve = findRoute(routes, {
    method: "GET",
    path: "/api/workspace/invitations/resolve"
  });

  assert.equal(workspaceSettings.params, workspaceSlugParamsValidator);
  assert.equal(workspacePatch.params, workspaceSlugParamsValidator);
  assert.equal(workspacePatch.body, workspaceCrud.operations.patch.body);
  assert.equal(workspaceSettingsPatch.params, workspaceSlugParamsValidator);
  assert.equal(workspaceSettingsPatch.body, workspaceSettingsCrud.operations.patch.body);
  assert.equal(workspaceMemberRole.params, routeParamsValidator);
  assert.equal(workspaceMemberRole.body, workspaceMembersContract.operations.updateMemberRole.body);
  assert.equal(workspaceMemberDelete.params, routeParamsValidator);
  assert.equal(workspaceInviteDelete.params, routeParamsValidator);
  assert.equal(workspaceInviteResolve.query, workspacePendingInvitationsContract.operations.resolve.query);
});

test("workspace core/settings routes mount one canonical workspace endpoint", async () => {
  const routes = await registerRoutes();
  const workspace = findRoute(routes, {
    method: "GET",
    path: "/api/w/:workspaceSlug"
  });
  const workspacePatch = findRoute(routes, {
    method: "PATCH",
    path: "/api/w/:workspaceSlug"
  });
  const workspaceSettings = findRoute(routes, {
    method: "GET",
    path: "/api/w/:workspaceSlug/settings"
  });
  const workspaceSettingsPatch = findRoute(routes, {
    method: "PATCH",
    path: "/api/w/:workspaceSlug/settings"
  });
  const adminWorkspaceSettings = findRoute(routes, {
    method: "GET",
    path: "/api/admin/w/:workspaceSlug/workspace/settings"
  });
  const consoleWorkspaceSettings = findRoute(routes, {
    method: "GET",
    path: "/api/console/w/:workspaceSlug/workspace/settings"
  });

  assert.ok(workspace);
  assert.equal(workspace?.visibility, "workspace");
  assert.equal(workspacePatch?.visibility, "workspace");
  assert.equal(workspace?.surface, "");
  assert.equal(workspacePatch?.surface, "");
  assert.ok(workspaceSettings);
  assert.equal(workspaceSettings?.visibility, "workspace");
  assert.equal(workspaceSettingsPatch?.visibility, "workspace");
  assert.equal(workspaceSettings?.surface, "");
  assert.equal(workspaceSettingsPatch?.surface, "");
  assert.equal(adminWorkspaceSettings, null);
  assert.equal(consoleWorkspaceSettings, null);
});

test("workspace directory routes leave out the create route when self-create is off", async () => {
  const routes = await registerRoutes({ workspaceSelfCreateEnabled: false });

  assert.equal(findRoute(routes, { method: "POST", path: "/api/workspaces" }), null);
  assert.equal(findRoute(routes, { method: "GET", path: "/api/workspaces" })?.path, "/api/workspaces");
});

test("workspace create handler preserves an omitted optional slug", async () => {
  const routes = await registerRoutes();
  const workspaceCreate = findRoute(routes, {
    method: "POST",
    path: "/api/workspaces"
  });
  const calls = [];

  await workspaceCreate.handler(
    createActionRequest({
      input: {
        body: { name: "Operations Team" }
      },
      executeAction: async (payload) => {
        calls.push(payload);
        return {};
      }
    }),
    createReplyDouble()
  );

  assert.deepEqual(calls, [{
    actionId: "workspace.workspaces.create",
    input: { name: "Operations Team" }
  }]);
  assert.equal(Object.hasOwn(calls[0].input, "slug"), false);
});

test("workspace invite and member handlers build action input from request.input", async () => {
  const routes = await registerRoutes();
  const workspaceCreate = findRoute(routes, {
    method: "POST",
    path: "/api/workspaces"
  });
  const workspaceInviteRedeem = findRoute(routes, {
    method: "POST",
    path: "/api/workspace/invitations/redeem"
  });
  const workspaceInviteResolve = findRoute(routes, {
    method: "GET",
    path: "/api/workspace/invitations/resolve"
  });
  const workspaceMemberRolePatch = findRoute(routes, {
    method: "PATCH",
    path: "/api/w/:workspaceSlug/members/:memberUserId/role"
  });
  const workspaceMemberDelete = findRoute(routes, {
    method: "DELETE",
    path: "/api/w/:workspaceSlug/members/:memberUserId"
  });
  const workspaceInviteCreate = findRoute(routes, {
    method: "POST",
    path: "/api/w/:workspaceSlug/invites"
  });
  const workspaceInviteDelete = findRoute(routes, {
    method: "DELETE",
    path: "/api/w/:workspaceSlug/invites/:inviteId"
  });
  const calls = [];
  const executeAction = async (payload) => {
    calls.push(payload);
    return {};
  };

  await workspaceCreate.handler(
    createActionRequest({
      input: {
        body: { name: "Operations", slug: "operations" }
      },
      executeAction
    }),
    createReplyDouble()
  );
  await workspaceInviteResolve.handler(
    createActionRequest({
      input: {
        query: { token: "token-0" }
      },
      executeAction
    }),
    createReplyDouble()
  );
  await workspaceInviteRedeem.handler(
    createActionRequest({
      input: {
        body: { token: "token-1", decision: "accept" }
      },
      executeAction
    }),
    createReplyDouble()
  );
  await workspaceMemberRolePatch.handler(
    createActionRequest({
      input: {
        params: { workspaceSlug: "acme", memberUserId: "12" },
        body: { roleSid: "admin" }
      },
      executeAction
    }),
    createReplyDouble()
  );
  await workspaceInviteCreate.handler(
    createActionRequest({
      input: {
        params: { workspaceSlug: "acme" },
        body: { email: "user@example.com", roleSid: "member" }
      },
      executeAction
    }),
    createReplyDouble()
  );
  await workspaceMemberDelete.handler(
    createActionRequest({
      input: {
        params: { workspaceSlug: "acme", memberUserId: "44" }
      },
      executeAction
    }),
    createReplyDouble()
  );
  await workspaceInviteDelete.handler(
    createActionRequest({
      input: {
        params: { workspaceSlug: "acme", inviteId: "55" }
      },
      executeAction
    }),
    createReplyDouble()
  );

  assert.deepEqual(calls[0], {
    actionId: "workspace.workspaces.create",
    input: { name: "Operations", slug: "operations" }
  });
  assert.deepEqual(calls[1], {
    actionId: "workspace.invitation.resolve",
    input: { token: "token-0" }
  });
  assert.deepEqual(calls[2].input, { token: "token-1", decision: "accept" });
  assert.deepEqual(calls[3].input, { workspaceSlug: "acme", memberUserId: "12", roleSid: "admin" });
  assert.deepEqual(calls[4].input, { workspaceSlug: "acme", email: "user@example.com", roleSid: "member" });
  assert.deepEqual(calls[5].input, { workspaceSlug: "acme", memberUserId: "44" });
  assert.deepEqual(calls[6].input, { workspaceSlug: "acme", inviteId: "55" });
});

test("workspace settings route handlers build action input from request.input", async () => {
  const routes = await registerRoutes();
  const workspaceSettingsPatch = findRoute(routes, {
    method: "PATCH",
    path: "/api/w/:workspaceSlug/settings"
  });
  const calls = [];
  const executeAction = async (payload) => {
    calls.push(payload);
    return {};
  };

  await workspaceSettingsPatch.handler(
    createActionRequest({
      input: {
        params: { workspaceSlug: "acme" },
        body: { lightPrimaryColor: "#0F6B54" }
      },
      executeAction
    }),
    createReplyDouble()
  );

  assert.deepEqual(calls[0], {
    actionId: "workspace.settings.update",
    input: { workspaceSlug: "acme", lightPrimaryColor: "#0F6B54" }
  });
});

test("workspace route handlers build action input from request.input", async () => {
  const routes = await registerRoutes();
  const workspacePatch = findRoute(routes, {
    method: "PATCH",
    path: "/api/w/:workspaceSlug"
  });
  const calls = [];
  const executeAction = async (payload) => {
    calls.push(payload);
    return {};
  };

  await workspacePatch.handler(
    createActionRequest({
      input: {
        params: { workspaceSlug: "acme" },
        body: { name: "Acme", avatarUrl: "https://example.com/acme.png" }
      },
      executeAction
    }),
    createReplyDouble()
  );

  assert.deepEqual(calls[0], {
    actionId: "workspace.workspaces.update",
    input: {
      workspaceSlug: "acme",
      name: "Acme",
      avatarUrl: "https://example.com/acme.png"
    }
  });
});
