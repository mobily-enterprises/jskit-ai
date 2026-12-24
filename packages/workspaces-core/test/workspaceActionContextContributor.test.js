import assert from "node:assert/strict";
import test from "node:test";
import { createWorkspaceActionContextContributor } from "../src/server/common/contributors/workspaceActionContextContributor.js";

test("workspace action context contributor resolves workspace context for workspace actions", async () => {
  const calls = [];
  const contributor = createWorkspaceActionContextContributor({
    workspaceService: {
      async resolveWorkspaceContextForUserBySlug(user, workspaceSlug, options) {
        calls.push({
          user,
          workspaceSlug,
          options
        });

        return {
          workspace: {
            id: 10,
            slug: "acme"
          },
          membership: {
            roleSid: "owner"
          },
          permissions: ["workspace.settings.update"]
        };
      }
    },
    workspaceSurfaceIds: ["admin", "app"]
  });

  const request = {
    user: {
      id: 42,
      email: "user@example.com"
    }
  };

  const contribution = await contributor.contribute({
    definition: {
      id: "workspace.settings.update",
      surfaces: ["admin", "app"]
    },
    input: {
      workspaceSlug: "Acme"
    },
    context: {
      requestMeta: {
        request
      }
    }
  });

  assert.deepEqual(calls, [
    {
      user: request.user,
      workspaceSlug: "Acme",
      options: {
        request
      }
    }
  ]);
  assert.deepEqual(contribution, {
    requestMeta: {
      resolvedWorkspaceContext: {
        workspace: {
          id: 10,
          slug: "acme"
        },
        membership: {
          roleSid: "owner"
        },
        permissions: ["workspace.settings.update"]
      }
    },
    workspace: {
      id: 10,
      slug: "acme"
    },
    membership: {
      roleSid: "owner"
    },
    permissions: ["workspace.settings.update"]
  });
});

test("workspace action context contributor ignores actions that do not require workspace context", async () => {
  const contributor = createWorkspaceActionContextContributor({
    workspaceService: {
      async resolveWorkspaceContextForUserBySlug() {
        throw new Error("should not be called");
      }
    }
  });

  const contribution = await contributor.contribute({
    actionId: "workspace.workspaces.list",
    input: {
      workspaceSlug: "acme"
    },
    context: {}
  });

  assert.deepEqual(contribution, {});
});

// A context that carries a workspace but not its membership and permissions takes them from the workspace the input
// names only when that is the same workspace: one workspace's permissions never authorize work scoped to another.
test("workspace action context contributor fills the membership and permissions of the context's own workspace only", async () => {
  const calls = [];
  const contributor = createWorkspaceActionContextContributor({
    workspaceService: {
      async resolveWorkspaceContextForUserBySlug(user, workspaceSlug, options) {
        calls.push({ user, workspaceSlug, options });
        return {
          workspace: {
            id: 10,
            slug: "acme",
            ownerUserId: 77
          },
          membership: {
            roleSid: "owner"
          },
          permissions: ["workspace.settings.update"]
        };
      }
    },
    workspaceSurfaceIds: ["admin", "app"]
  });

  const request = {
    user: {
      id: 42
    }
  };
  const contribute = (workspace) => contributor.contribute({
    definition: {
      id: "workspace.members.list",
      surfaces: ["admin", "app"]
    },
    input: {
      workspaceSlug: "acme"
    },
    context: {
      workspace,
      requestMeta: {
        request
      }
    }
  });

  const contribution = await contribute({ id: "10" });
  assert.deepEqual(calls, [
    {
      user: request.user,
      workspaceSlug: "acme",
      options: {
        request
      }
    }
  ]);
  assert.deepEqual(contribution, {
    requestMeta: {
      resolvedWorkspaceContext: {
        workspace: {
          id: 10,
          slug: "acme",
          ownerUserId: 77
        },
        membership: {
          roleSid: "owner"
        },
        permissions: ["workspace.settings.update"]
      }
    },
    membership: {
      roleSid: "owner"
    },
    permissions: ["workspace.settings.update"]
  });

  // Another workspace's context would be workspace 1's rows under workspace 10's permissions: refused.
  await assert.rejects(contribute({ id: 1 }), (error) => {
    assert.equal(error instanceof TypeError, true);
    assert.match(error.message, /workspace 1 .*workspace 10 \(acme\)/u);
    return true;
  });
});

test("workspace action context contributor resolves context for workspace-visible routes without an explicit action list", async () => {
  const calls = [];
  const contributor = createWorkspaceActionContextContributor({
    workspaceService: {
      async resolveWorkspaceContextForUserBySlug(user, workspaceSlug, options) {
        calls.push({ user, workspaceSlug, options });
        return {
          workspace: {
            id: 33,
            slug: "acme"
          },
          membership: {
            roleSid: "admin"
          },
          permissions: ["assistant.chat.use"]
        };
      }
    }
  });

  const request = {
    user: {
      id: 42
    },
    routeOptions: {
      config: {
        visibility: "workspace"
      }
    }
  };

  const contribution = await contributor.contribute({
    definition: {
      id: "assistant.conversations.list",
      surfaces: ["admin"]
    },
    input: {
      workspaceSlug: "acme"
    },
    context: {
      requestMeta: {
        request
      }
    }
  });

  assert.deepEqual(calls, [
    {
      user: request.user,
      workspaceSlug: "acme",
      options: {
        request
      }
    }
  ]);
  assert.deepEqual(contribution, {
    requestMeta: {
      resolvedWorkspaceContext: {
        workspace: {
          id: 33,
          slug: "acme"
        },
        membership: {
          roleSid: "admin"
        },
        permissions: ["assistant.chat.use"]
      }
    },
    workspace: {
      id: 33,
      slug: "acme"
    },
    membership: {
      roleSid: "admin"
    },
    permissions: ["assistant.chat.use"]
  });
});

test("workspace action context contributor resolves context for workspace surfaces even when route visibility is public", async () => {
  const calls = [];
  const contributor = createWorkspaceActionContextContributor({
    workspaceService: {
      async resolveWorkspaceContextForUserBySlug(user, workspaceSlug, options) {
        calls.push({ user, workspaceSlug, options });
        return {
          workspace: {
            id: 77,
            slug: "acme"
          },
          membership: {
            roleSid: "member"
          },
          permissions: ["crud.breeds.list"]
        };
      }
    },
    workspaceSurfaceIds: ["admin", "app"]
  });

  const request = {
    user: {
      id: 42
    },
    routeOptions: {
      config: {
        surface: "admin",
        visibility: "public"
      }
    }
  };

  const contribution = await contributor.contribute({
    definition: {
      id: "crud.breeds.list",
      surfaces: ["admin"]
    },
    input: {
      workspaceSlug: "acme"
    },
    context: {
      requestMeta: {
        request
      }
    }
  });

  assert.deepEqual(calls, [
    {
      user: request.user,
      workspaceSlug: "acme",
      options: {
        request
      }
    }
  ]);
  assert.deepEqual(contribution, {
    requestMeta: {
      resolvedWorkspaceContext: {
        workspace: {
          id: 77,
          slug: "acme"
        },
        membership: {
          roleSid: "member"
        },
        permissions: ["crud.breeds.list"]
      }
    },
    workspace: {
      id: 77,
      slug: "acme"
    },
    membership: {
      roleSid: "member"
    },
    permissions: ["crud.breeds.list"]
  });
});

test("workspace action context contributor permits missing membership only for an explicitly optional active surface", async () => {
  const calls = [];
  const contributor = createWorkspaceActionContextContributor({
    workspaceService: {
      async resolveWorkspaceContextForUserBySlug(user, workspaceSlug, options) {
        calls.push({ user, workspaceSlug, options });
        return {
          workspace: { id: 77, slug: "acme" },
          membership: null,
          permissions: []
        };
      }
    },
    workspaceMembershipOptionalSurfaceIds: ["app"],
    workspaceSurfaceIds: ["admin", "app"]
  });
  const request = {
    user: { id: 42 },
    routeOptions: {
      config: {
        surface: "app",
        visibility: "public"
      }
    }
  };

  const contribution = await contributor.contribute({
    definition: {
      id: "customer.pets.list",
      surfaces: ["app"]
    },
    input: { workspaceSlug: "acme" },
    context: {
      requestMeta: { request },
      surface: "app"
    }
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.requireMembership, false);
  assert.deepEqual(contribution.workspace, { id: 77, slug: "acme" });
  assert.equal(contribution.membership, null);
  assert.deepEqual(contribution.permissions, []);
});

test("workspace action context contributor keeps the resolved context a member or role context carries for the action's workspace", async () => {
  const calls = [];
  const contributor = createWorkspaceActionContextContributor({
    workspaceService: {
      async resolveWorkspaceContextForUserBySlug(user, workspaceSlug) {
        calls.push(workspaceSlug);
        return { workspace: { id: 11, slug: workspaceSlug }, membership: null, permissions: [] };
      }
    },
    workspaceSurfaceIds: ["app"]
  });
  // A role context's membership, which no read finds.
  const carried = {
    workspace: { id: 10, slug: "acme" },
    membership: { workspaceId: "10", userId: "42", roleSid: "owner", status: "active" },
    permissions: ["*"]
  };
  const context = {
    actor: { id: 42 },
    workspace: carried.workspace,
    membership: carried.membership,
    permissions: carried.permissions,
    requestMeta: { resolvedWorkspaceContext: carried }
  };
  const contribute = (workspaceSlug) => contributor.contribute({
    definition: { id: "templates.install", surfaces: ["app"] },
    input: { workspaceSlug },
    context
  });

  assert.deepEqual(await contribute("ACME"), { requestMeta: { resolvedWorkspaceContext: carried } });
  assert.deepEqual(calls, [], "the carried context of the same workspace is not resolved again");
  // Another workspace's slug is resolved as before.
  assert.deepEqual((await contribute("other")).requestMeta.resolvedWorkspaceContext.workspace, { id: 11, slug: "other" });
  assert.deepEqual(calls, ["other"]);
});
