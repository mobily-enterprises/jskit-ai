import assert from "node:assert/strict";
import test from "node:test";
import { createWorkspaceBootstrapContributor } from "../src/server/workspaceBootstrapContributor.js";
import { resolveTenancyProfile } from "../src/shared/tenancyProfile.js";

function createAuthenticatedProfile(overrides = {}) {
  return {
    id: "7",
    authProvider: "local",
    authProviderUserSid: "user-7",
    username: "tester",
    displayName: "Test User",
    email: "test@example.com",
    ...overrides
  };
}

test("workspace bootstrap contributor answers the actor's pending invites, asked with the actor's context", async () => {
  const profile = createAuthenticatedProfile();
  const pendingServiceCalls = [];
  const pendingInvite = {
    id: "10",
    workspaceId: "3",
    workspaceSlug: "acme",
    workspaceName: "Acme",
    workspaceAvatarUrl: "",
    roleSid: "member",
    status: "pending",
    expiresAt: "2030-01-01T00:00:00.000Z",
    token: "opaque-token"
  };
  const contributor = createWorkspaceBootstrapContributor({
    workspaceService: {
      async listWorkspacesForUser() {
        return [];
      },
      async resolveWorkspaceContextForUserBySlug() {
        return null;
      }
    },
    workspacePendingInvitationsService: {
      async listPendingInvitesForUser(user, options = {}) {
        pendingServiceCalls.push({
          user,
          options
        });
        return [pendingInvite];
      }
    },
    userProfilesRepository: {
      async findById() {
        return profile;
      }
    },
    workspaceInvitationsEnabled: true,
    tenancyProfile: resolveTenancyProfile({
      tenancyMode: "workspaces"
    })
  });

  const payload = await contributor.contribute({
    payload: {
      session: {
        authenticated: true,
        userId: profile.id
      }
    }
  });

  assert.deepEqual(payload.pendingInvites, [pendingInvite]);
  assert.equal(pendingServiceCalls.length, 1);
  assert.equal(pendingServiceCalls[0].user.id, profile.id);
  assert.equal(pendingServiceCalls[0].options?.context?.actor?.id, profile.id);
});

test("workspace bootstrap contributor resolves workspace slug from bootstrap query", async () => {
  const profile = createAuthenticatedProfile();
  const calls = [];
  const contributor = createWorkspaceBootstrapContributor({
    workspaceService: {
      async listWorkspacesForUser() {
        return [];
      },
      async resolveWorkspaceContextForUserBySlug(_user, workspaceSlug) {
        calls.push(workspaceSlug);
        return null;
      }
    },
    workspacePendingInvitationsService: {
      async listPendingInvitesForUser() {
        return [];
      }
    },
    userProfilesRepository: {
      async findById() {
        return profile;
      }
    },
    workspaceInvitationsEnabled: true,
    tenancyProfile: resolveTenancyProfile({
      tenancyMode: "workspaces"
    })
  });

  const payload = await contributor.contribute({
    query: {
      workspaceSlug: "  AcMe  "
    },
    payload: {
      session: {
        authenticated: true,
        userId: profile.id
      }
    }
  });

  assert.deepEqual(calls, ["acme"]);
  assert.deepEqual(payload.requestedWorkspace, {
    slug: "acme",
    status: "resolved"
  });
});

test("workspace bootstrap contributor reports unauthenticated requested workspace without generic bootstrap work", async () => {
  const contributor = createWorkspaceBootstrapContributor({
    workspaceService: {
      async listWorkspacesForUser() {
        assert.fail("listWorkspacesForUser should not run for unauthenticated payloads");
      },
      async resolveWorkspaceContextForUserBySlug() {
        assert.fail("resolveWorkspaceContextForUserBySlug should not run for unauthenticated payloads");
      }
    },
    workspacePendingInvitationsService: {
      async listPendingInvitesForUser() {
        assert.fail("listPendingInvitesForUser should not run for unauthenticated payloads");
      }
    },
    userProfilesRepository: {
      async findById() {
        assert.fail("findById should not run for unauthenticated payloads");
      }
    },
    workspaceInvitationsEnabled: true,
    tenancyProfile: resolveTenancyProfile({
      tenancyMode: "workspaces"
    })
  });

  const payload = await contributor.contribute({
    query: {
      workspaceSlug: "AcMe"
    },
    payload: {
      session: {
        authenticated: false
      }
    }
  });

  assert.deepEqual(payload, {
    tenancy: {
      mode: "workspaces",
      workspace: {
        enabled: true,
        autoProvision: false,
        allowSelfCreate: false,
        slugPolicy: "user_selected"
      }
    },
    app: {
      features: {
        workspaceSwitching: true,
        workspaceInvites: true
      }
    },
    requestedWorkspace: {
      slug: "acme",
      status: "unauthenticated"
    }
  });
});
