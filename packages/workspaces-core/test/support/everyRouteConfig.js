// Everything on: workspaces tenancy with self-creation and invitations, so WorkspacesFeature registers every route it
// can serve. A new object each call, which a test may change.
export function everyRouteConfig() {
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
