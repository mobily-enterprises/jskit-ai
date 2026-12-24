import assert from "node:assert/strict";
import test from "node:test";
import knexLib from "knex";
import { createAuthExtensions } from "@jskit-ai/auth-core/server/authExtensions";
import { ActionProvider } from "@jskit-ai/kernel/server/actions";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createCapabilityRuntime, defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { createBootstrapRuntime, EventProvider } from "@jskit-ai/kernel/server/runtime";
import { createTestResourceRuntime } from "@jskit-ai/resource-runtime/test";
import { createUsersExtensions } from "@jskit-ai/users-core/server/usersExtensions";
import { WorkspacesFeature, createWorkspacesRuntime } from "../src/server/WorkspacesFeature.js";
import { WorkspacesIntegrationsProvider } from "../src/server/WorkspacesIntegrationsProvider.js";
import packageJson from "../package.json" with { type: "json" };

function runtimeConfig() {
  return {
    appPublicUrl: "http://localhost:5173",
    tenancyMode: "workspaces",
    tenancyPolicy: { workspace: { allowSelfCreate: true, autoProvision: "unless-member" } },
    workspaceInvitations: { enabled: true },
    workspaceMembers: { defaults: { inviteExpiresInMs: 86400000 } },
    workspaceSettings: { defaults: { invitesEnabled: true } },
    surfaceDefaultId: "customer",
    surfaceDefinitions: {
      customer: { id: "customer", requiresWorkspace: true, accessPolicyId: "workspace_authenticated" }
    },
    surfaceAccessPolicies: {
      workspace_authenticated: { requireWorkspaceMembership: false }
    },
    roleCatalog: {
      workspace: { defaultInviteRole: "member" },
      roles: {
        owner: { permissions: ["workspace.*"] },
        member: { assignable: true, permissions: ["workspace.settings.view"] }
      }
    }
  };
}

// WorkspacesFeature started with its integrations on an empty SQLite database, with `config` and a router double that
// records each route as "METHOD path".
async function startWorkspacesFeature(t, config) {
  const routes = [];
  const routeAuth = new Map();
  const visibilityResolvers = [];
  const audienceContributors = [];
  const bootstrap = createBootstrapRuntime();
  const authExtensions = createAuthExtensions();
  const usersExtensions = createUsersExtensions();
  const knex = knexLib({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });
  t.after(() => knex.destroy());
  const resourceRuntime = await createTestResourceRuntime({ knex });
  const started = {};
  const probe = defineProvider({
    id: "test.workspaces.probe",
    requires: {
      actions: "runtime.actions",
      events: "runtime.events",
      membershipsCapability: "workspaces.memberships",
      recordsCapability: "workspaces",
      workspaceCapability: "workspaces.core"
    },
    setup({ actions, events, membershipsCapability, recordsCapability, workspaceCapability }) {
      started.actionCatalogue = actions;
      started.eventRuntime = events;
      started.memberships = membershipsCapability;
      started.workspaceRecords = recordsCapability;
      started.workspaces = workspaceCapability;
      return {};
    }
  });
  const runtime = createCapabilityRuntime({
    inputs: {
      "runtime.logger": silentLogger,
      "auth.extensions": authExtensions,
      "runtime.app-root": process.cwd(),
      "runtime.bootstrap": bootstrap,
      "runtime.config": config,
      "runtime.env": { APP_ENV: "test" },
      "runtime.http": {
        router: {
          register(method, path, options) {
            routes.push(`${method} ${path}`);
            routeAuth.set(`${method} ${path}`, options?.auth);
          }
        },
        registerVisibilityResolver(resolver) {
          visibilityResolvers.push(resolver);
        }
      },
      "runtime.resources": resourceRuntime,
      "runtime.realtime": {
        registerAudienceContributor(contributor) {
          audienceContributors.push(contributor);
        }
      },
      "users.profiles": { async findById() { return null; } },
      "users.settings": { async findByUserId() { return null; } },
      "users.extensions": usersExtensions
    },
    providers: [EventProvider, ActionProvider, WorkspacesFeature, WorkspacesIntegrationsProvider, probe]
  });

  await runtime.start();
  return {
    ...started,
    routes,
    routeAuth,
    visibilityResolvers,
    audienceContributors,
    bootstrap,
    authExtensions,
    usersExtensions,
    resourceRuntime
  };
}

test("WorkspacesFeature assembles workspace behavior and explicit integrations", async (t) => {
  const {
    actionCatalogue,
    eventRuntime,
    memberships,
    workspaceRecords,
    workspaces,
    routes,
    routeAuth,
    visibilityResolvers,
    audienceContributors,
    bootstrap,
    authExtensions,
    usersExtensions,
    resourceRuntime
  } = await startWorkspacesFeature(t, runtimeConfig());

  assert.deepEqual(resourceRuntime.ownedTables(), [
    { name: "workspaces", tableName: "workspaces", featureId: "workspaces.core" },
    { name: "workspaceMemberships", tableName: "workspace_memberships", featureId: "workspaces.core" },
    { name: "workspaceInvites", tableName: "workspace_invites", featureId: "workspaces.core" },
    { name: "workspaceSettings", tableName: "workspace_settings", featureId: "workspaces.core" }
  ]);
  assert.equal(typeof workspaces.services.directory.resolveWorkspaceContextForUserBySlug, "function");
  assert.deepEqual(Object.keys(workspaces.repositories).sort(), ["workspaceInvites", "workspaceSettings"]);
  assert.equal(typeof workspaceRecords.findBySlug, "function");
  assert.equal(typeof workspaceRecords.lock, "function");
  assert.equal(typeof memberships.addMember, "function");
  assert.equal(typeof memberships.activeMemberIds, "function");
  assert.equal(typeof workspaces.services.members.prepareInvite, "function");
  assert.equal(typeof workspaces.services.members.sendInvite, "function");
  assert.equal(routes.includes("POST /api/workspaces"), true);
  assert.equal(routes.includes("GET /api/workspace/invitations/resolve"), true);
  // Open to anyone, but its caller's session is read: the invited address is answered in full only to its own account.
  assert.equal(routeAuth.get("GET /api/workspace/invitations/resolve"), "optional");
  assert.equal(actionCatalogue.listDefinitions().length, 16);
  assert.deepEqual(bootstrap.diagnostics().contributorIds, ["workspaces.bootstrap"]);
  assert.deepEqual(eventRuntime.diagnostics().listenerIds, ["workspaces.account-deletion-check"], "an owner of a shared workspace can't delete their account");
  assert.deepEqual(visibilityResolvers.map((entry) => entry.id), ["workspaces.visibility"]);
  assert.deepEqual(usersExtensions.diagnostics().profileSyncLifecycleContributorIds, ["workspaces.provisioning"]);
  assert.deepEqual(authExtensions.diagnostics().invitationContextResolverIds, ["workspaces.invitation"]);
  assert.deepEqual(authExtensions.diagnostics().policyContextResolverIds, ["workspaces.policy"]);
  assert.deepEqual(audienceContributors.map((entry) => entry.id), ["workspaces.memberships"]);

  // Sign-in provisioning is told the invitation the sign-in carries: with "unless-member" one naming a workspace means
  // no workspace of one's own, decided before any read (this database has no tables, so a read would fail).
  const [provisioning] = usersExtensions.profileSyncLifecycleContributors();
  const profile = { id: "5", email: "ivy@example.com", displayName: "Ivy" };
  await provisioning.afterIdentityProfileSynced({ profile, created: true, invitation: { workspaceId: "3" }, options: {} });
  await assert.rejects(provisioning.afterIdentityProfileSynced({ profile, created: true, invitation: null, options: {} }),
    /workspace_memberships/u, "without an invitation it reads the person's memberships");
});

// The package metadata's route list feeds the catalog and the agent docs: it names every route the feature serves with
// everything on, and no other.
test("the package metadata lists exactly the routes WorkspacesFeature registers", async (t) => {
  const { routes } = await startWorkspacesFeature(t, runtimeConfig());
  const listed = packageJson.jskit.metadata.server.routes.map(({ method, path }) => `${method} ${path}`);

  assert.deepEqual([...listed].sort(), [...new Set(routes)].sort());
  assert.equal(listed.length, new Set(listed).size, "each route listed once");
});

// Which routes WorkspacesFeature itself mounts as the tenancy mode and the invitation policy
// (resolveWorkspaceInvitationsPolicy) decide, started for real.
test("WorkspacesFeature mounts the workspace and invitation routes only as the tenancy mode and invitation policy allow", async (t) => {
  const WORKSPACE_ROUTES = ["GET /api/workspaces", "GET /api/w/:workspaceSlug", "PATCH /api/w/:workspaceSlug", "GET /api/w/:workspaceSlug/settings"];
  const INVITATION_ROUTES = [
    "GET /api/workspace/invitations/resolve",
    "GET /api/workspace/invitations/pending",
    "POST /api/workspace/invitations/redeem",
    "GET /api/w/:workspaceSlug/invites",
    "POST /api/w/:workspaceSlug/invites",
    "DELETE /api/w/:workspaceSlug/invites/:inviteId"
  ];
  const routesWith = async (changes) => {
    const config = { ...runtimeConfig(), ...changes };
    return (await startWorkspacesFeature(t, config)).routes;
  };
  const mounted = (routes, expected) => expected.filter((route) => routes.includes(route));

  const none = await routesWith({ tenancyMode: "none", tenancyPolicy: {} });
  assert.deepEqual(none, [], "no workspaces, no workspace or invitation route");

  const personal = await routesWith({ tenancyMode: "personal", tenancyPolicy: {} });
  assert.deepEqual(mounted(personal, WORKSPACE_ROUTES), WORKSPACE_ROUTES);
  assert.deepEqual(mounted(personal, INVITATION_ROUTES), INVITATION_ROUTES, "personal mode invites unless told not to");
  assert.equal(personal.includes("POST /api/workspaces"), false, "no self-create in personal mode");

  const personalWithoutInvitations = await routesWith({
    tenancyMode: "personal",
    tenancyPolicy: {},
    workspaceInvitations: { enabled: true, allowInPersonalMode: false }
  });
  assert.deepEqual(mounted(personalWithoutInvitations, WORKSPACE_ROUTES), WORKSPACE_ROUTES);
  assert.deepEqual(mounted(personalWithoutInvitations, INVITATION_ROUTES), []);

  const workspacesWithoutInvitations = await routesWith({ workspaceInvitations: { enabled: false } });
  assert.deepEqual(mounted(workspacesWithoutInvitations, WORKSPACE_ROUTES), WORKSPACE_ROUTES);
  assert.equal(workspacesWithoutInvitations.includes("POST /api/workspaces"), true);
  assert.deepEqual(mounted(workspacesWithoutInvitations, INVITATION_ROUTES), []);

  const workspacesWithoutSelfCreate = await routesWith({ tenancyPolicy: {} });
  assert.deepEqual(mounted(workspacesWithoutSelfCreate, WORKSPACE_ROUTES), WORKSPACE_ROUTES);
  assert.equal(workspacesWithoutSelfCreate.includes("POST /api/workspaces"), false, "self-create only when the policy allows it");

  assert.deepEqual(mounted(await routesWith({}), INVITATION_ROUTES), INVITATION_ROUTES);
});

test("workspace realtime audiences are the actor's active memberships", async () => {
  const audienceContributors = [];
  const noop = () => {};
  WorkspacesIntegrationsProvider.setup({
    actions: { registerContextContributor: noop },
    authExtensions: { registerPolicyContextResolver: noop },
    config: runtimeConfig(),
    http: { registerVisibilityResolver: noop },
    realtime: { registerAudienceContributor: (entry) => audienceContributors.push(entry) },
    usersExtensions: { registerProfileSyncLifecycleContributor: noop },
    workspaceMemberships: {
      async listActiveWorkspaceIdsByUserIds(userIds) {
        assert.deepEqual(userIds, ["9", "10"]);
        return new Map([["9", ["11", "12"]], ["10", []]]);
      }
    },
    workspaces: {
      invitationsEnabled: false,
      services: { directory: { async resolveWorkspaceContextForUserBySlug() { return null; } } }
    }
  });
  assert.equal(audienceContributors.length, 1);
  assert.deepEqual(await audienceContributors[0].resolveActorsScopes(["9", "10"]), new Map([
    ["9", [
      { kind: "workspace", id: "11" },
      { kind: "workspace_user", workspaceId: "11", userId: "9" },
      { kind: "workspace", id: "12" },
      { kind: "workspace_user", workspaceId: "12", userId: "9" }
    ]],
    ["10", []]
  ]));
});

test("a realtime question about some scopes reads only their workspaces' memberships, and none for user rooms", async () => {
  const audienceContributors = [];
  const reads = [];
  const noop = () => {};
  WorkspacesIntegrationsProvider.setup({
    actions: { registerContextContributor: noop },
    authExtensions: { registerPolicyContextResolver: noop },
    config: runtimeConfig(),
    http: { registerVisibilityResolver: noop },
    realtime: { registerAudienceContributor: (entry) => audienceContributors.push(entry) },
    usersExtensions: { registerProfileSyncLifecycleContributor: noop },
    workspaceMemberships: {
      async listActiveWorkspaceIdsByUserIds() {
        throw new Error("A question about some scopes never reads every membership of the actors");
      },
      async listActiveWorkspaceIdsByUserIdsAmong(userIds, workspaceIds) {
        reads.push({ userIds, workspaceIds });
        return new Map([["9", ["11"]], ["10", []]]);
      }
    },
    workspaces: {
      invitationsEnabled: false,
      services: { directory: { async resolveWorkspaceContextForUserBySlug() { return null; } } }
    }
  });
  const [contributor] = audienceContributors;

  assert.deepEqual(await contributor.resolveActorsScopes(["9", "10"], { scopes: [{ kind: "user", id: "4" }] }), new Map());
  assert.deepEqual(reads, [], "No workspace scope asked, no memberships read");

  assert.deepEqual(await contributor.resolveActorsScopes(["9", "10"], {
    scopes: [{ kind: "workspace", id: "11" }, { kind: "workspace_user", workspaceId: "11", userId: "9" }, { kind: "user", id: "4" }]
  }), new Map([
    ["9", [{ kind: "workspace", id: "11" }, { kind: "workspace_user", workspaceId: "11", userId: "9" }]],
    ["10", []]
  ]));
  assert.deepEqual(reads, [{ userIds: ["9", "10"], workspaceIds: ["11"] }]);
});

test("workspace settings color defaults must be hex colors", () => {
  const config = runtimeConfig();
  config.workspaceSettings.defaults.lightPrimaryColor = "charcoal";
  assert.throws(
    () => createWorkspacesRuntime({ config, env: {}, resources: { workspaceSettings: {}, workspaceInvites: {} } }),
    /runtime\.config\.workspaceSettings\.defaults\.lightPrimaryColor must be a hex color/
  );
});
