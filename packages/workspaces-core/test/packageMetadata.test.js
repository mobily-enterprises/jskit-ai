import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import knexLib from "knex";
import { createAuthExtensions } from "@jskit-ai/auth-core/server/authExtensions";
import { ActionProvider } from "@jskit-ai/kernel/server/actions";
import { createBootstrapRuntime, EventProvider } from "@jskit-ai/kernel/server/runtime";
import { createTestResourceRuntime } from "@jskit-ai/resource-runtime/test";
import { createUsersExtensions } from "@jskit-ai/users-core/server/usersExtensions";
import { assertRoutesMatchManifest, recordFeatureRoutes } from "../../kernel/test-support/routeManifest.js";
import { WorkspacesFeature } from "../src/server/WorkspacesFeature.js";
import { WorkspacesIntegrationsProvider } from "../src/server/WorkspacesIntegrationsProvider.js";
import packageJson from "../package.json" with { type: "json" };

const packageMetadata = packageJson.jskit;

const TEST_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = path.resolve(TEST_DIRECTORY, "..");

function findRoute(method, routePath) {
  const routes = packageMetadata?.metadata?.server?.routes;
  return Array.isArray(routes)
    ? routes.find((entry) => entry?.method === method && entry?.path === routePath) || null
    : null;
}

// Everything on: workspaces tenancy with self-creation and invitations, so WorkspacesFeature registers every route it
// can serve.
function everyRouteConfig() {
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

test("workspaces-core's published server routes are exactly the routes WorkspacesFeature registers with everything on", async (t) => {
  const knex = knexLib({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });
  t.after(() => knex.destroy());
  const routes = await recordFeatureRoutes(t, {
    providers: [EventProvider, ActionProvider, WorkspacesFeature, WorkspacesIntegrationsProvider],
    inputs: {
      "auth.extensions": createAuthExtensions(),
      "runtime.app-root": process.cwd(),
      "runtime.bootstrap": createBootstrapRuntime(),
      "runtime.config": everyRouteConfig(),
      "runtime.env": { APP_ENV: "test" },
      "runtime.resources": await createTestResourceRuntime({ knex }),
      "runtime.realtime": { registerAudienceContributor() {} },
      "users.profiles": { async findById() { return null; } },
      "users.settings": { async findByUserId() { return null; } },
      "users.extensions": createUsersExtensions()
    }
  });

  assertRoutesMatchManifest(packageJson, routes);
});

test("workspaces-core packageMetadata advertises public invite resolution route metadata", () => {
  assert.deepEqual(findRoute("GET", "/api/workspace/invitations/resolve"), {
    method: "GET",
    path: "/api/workspace/invitations/resolve",
    summary: "Resolve safe public workspace invitation metadata."
  });
});

test("workspaces-core publishes an app-owned editable role catalog pattern", async () => {
  const source = await readFile(
    path.join(PACKAGE_DIR, "patterns", "workspace-server", "example", "config", "roles.js"),
    "utf8"
  );

  assert.match(source, /export const roleCatalog/);
  assert.equal(Object.hasOwn(packageMetadata, "mutations"), false);
});

test("workspaces-core publishes an app-owned editable workspace invite email pattern", async () => {
  const source = await readFile(
    path.join(
      PACKAGE_DIR,
      "patterns",
      "workspace-server",
      "example",
      "packages",
      "main",
      "src",
      "server",
      "email",
      "workspaceInviteEmail.js"
    ),
    "utf8"
  );

  assert.match(source, /function renderWorkspaceInviteEmail/);
  assert.match(source, /export \{ renderWorkspaceInviteEmail \}/);
  assert.match(source, /inviteUrl/);
  assert.deepEqual(packageMetadata.migrations, { directories: ["migrations"] });
});

test("workspaces-core's pattern provides the invite email and mailer from one application feature", async () => {
  const source = await readFile(
    path.join(PACKAGE_DIR, "patterns", "workspace-server", "example", "packages", "main", "src", "server", "WorkspaceInvitationsFeature.js"),
    "utf8"
  );

  assert.match(source, /inviteEmailTemplate: "workspaces\.invite-email-template"/);
  assert.match(source, /inviteMailer: "workspaces\.invite-mailer"/);
  assert.match(source, /inviteEmailTemplate: renderWorkspaceInviteEmail/);
  assert.match(source, /inviteMailer: createWorkspaceInviteMailer\(\{ env \}\)/);
});
