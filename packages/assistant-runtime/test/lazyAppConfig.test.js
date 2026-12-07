import { createMemoryTurnRequests } from "./support/memoryTurnRequests.js";
import { createMemoryTurnLeases } from "./support/memoryTurnLeases.js";
import assert from "node:assert/strict";
import test from "node:test";
import { createSchema } from "json-rest-schema";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { createRouter } from "../../kernel/server/http/lib/router.js";
import { actionIds } from "../src/server/actionIds.js";
import { registerRoutes } from "../src/server/registerRoutes.js";
import { createChatService } from "../src/server/services/chatService.js";

function createAssistantAppConfig() {
  return {
    surfaceDefinitions: {
      admin: {
        id: "admin",
        enabled: true,
        requiresWorkspace: true,
        accessPolicyId: "workspace_member"
      }
    },
    assistantSurfaces: {
      admin: {
        settingsSurfaceId: "admin",
        configScope: "workspace"
      }
    }
  };
}

function createWorkspaceServerScopeSupport() {
  return Object.freeze({
    available: true,
    params: Object.freeze({
      schema: createSchema({
        workspaceSlug: {
          type: "string",
          required: true,
          lowercase: true,
          minLength: 1,
          maxLength: 160
        }
      }),
      mode: "patch"
    }),
    buildInputFromRouteParams(params = {}) {
      const workspaceSlug = String(params?.workspaceSlug || "").trim().toLowerCase();
      return workspaceSlug ? { workspaceSlug } : {};
    },
    resolveWorkspace(context = {}, input = {}) {
      return input.workspace || context.workspace || null;
    }
  });
}

function createAssistantTestApp({
  workspaceScopeSupport = null,
  router = null
} = {}) {
  const resolvedRouter = router || createRouter();

  return {
    router: resolvedRouter,
    workspaceScopeSupport
  };
}

function findRoute(routes, { method, path }) {
  return routes.find((entry) => entry.method === method && entry.path === path) || null;
}

test("registerRoutes exposes JSON:API contracts for assistant settings and transcript endpoints", () => {
  const testApp = createAssistantTestApp({
    workspaceScopeSupport: createWorkspaceServerScopeSupport()
  });

  registerRoutes(testApp.router, {
    config: createAssistantAppConfig(),
    workspaceScopeSupport: testApp.workspaceScopeSupport
  });
  const routes = testApp.router.list();
  const publicSettingsReadRoute = findRoute(routes, {
    method: "GET",
    path: "/api/assistant/:surfaceId/settings"
  });
  const publicSettingsUpdateRoute = findRoute(routes, {
    method: "PATCH",
    path: "/api/assistant/:surfaceId/settings"
  });
  const publicConversationsRoute = findRoute(routes, {
    method: "GET",
    path: "/api/assistant/:surfaceId/conversations"
  });
  const publicConversationMessagesRoute = findRoute(routes, {
    method: "GET",
    path: "/api/assistant/:surfaceId/conversations/:conversationId/messages"
  });

  assert.equal(publicSettingsReadRoute?.transport?.kind, "jsonapi-resource");
  assert.equal(publicSettingsUpdateRoute?.transport?.kind, "jsonapi-resource");
  assert.equal(publicConversationsRoute?.transport?.kind, "jsonapi-resource");
  assert.equal(publicConversationMessagesRoute?.transport?.kind, "jsonapi-resource");
  assert.equal(publicSettingsReadRoute?.schema?.response?.[200]?.required?.[0], "data");
  assert.equal(publicSettingsUpdateRoute?.schema?.body?.required?.[0], "data");
  assert.equal(publicSettingsUpdateRoute?.schema?.response?.[200]?.required?.[0], "data");
  assert.equal(publicConversationsRoute?.schema?.response?.[200]?.required?.[0], "data");
  assert.equal(publicConversationMessagesRoute?.schema?.response?.[200]?.required?.[0], "data");
});

test("registerRoutes forwards the resolved host surface through every direct action", async () => {
  const workspaceScopeSupport = createWorkspaceServerScopeSupport();
  const testApp = createAssistantTestApp({ workspaceScopeSupport });
  registerRoutes(testApp.router, { config: createAssistantAppConfig(), workspaceScopeSupport });
  const routes = testApp.router.list();
  const routeCases = [
    {
      actionId: actionIds.settingsRead,
      method: "GET",
      path: "/api/w/:workspaceSlug/assistant/:surfaceId/settings"
    },
    {
      actionId: actionIds.settingsUpdate,
      body: { data: { attributes: {} } },
      method: "PATCH",
      path: "/api/w/:workspaceSlug/assistant/:surfaceId/settings"
    },
    {
      actionId: actionIds.chatStream,
      body: { input: "hello", messageId: "msg_1" },
      method: "POST",
      path: "/api/w/:workspaceSlug/assistant/:surfaceId/chat/stream"
    },
    {
      actionId: actionIds.conversationsList,
      method: "GET",
      path: "/api/w/:workspaceSlug/assistant/:surfaceId/conversations"
    },
    {
      actionId: actionIds.conversationMessagesList,
      method: "GET",
      path: "/api/w/:workspaceSlug/assistant/:surfaceId/conversations/:conversationId/messages"
    },
    {
      actionId: actionIds.conversationCancel,
      method: "POST",
      path: "/api/w/:workspaceSlug/assistant/:surfaceId/conversations/:conversationId/cancel"
    }
  ];

  for (const routeCase of routeCases) {
    const route = findRoute(routes, routeCase);
    assert.ok(route, `Expected ${routeCase.method} ${routeCase.path} to be registered.`);
    let capturedAction = null;
    const reply = {
      raw: {
        end() {},
        flushHeaders() {},
        off() {},
        on() {},
        write() {}
      },
      code() {
        return this;
      },
      header() {
        return this;
      },
      hijack() {
        return this;
      },
      send() {
        return this;
      }
    };
    await route.handler(
      {
        raw: {
          off() {},
          on() {}
        },
        headers: {
          "x-jskit-surface": "admin"
        },
        input: {
          body: routeCase.body || {},
          params: {
            conversationId: "conversation_1",
            surfaceId: "admin",
            workspaceSlug: "acme"
          },
          query: {
            limit: 20
          }
        },
        async executeAction(action) {
          capturedAction = action;
          return {};
        }
      },
      reply
    );
    assert.equal(capturedAction?.actionId, routeCase.actionId);
    assert.equal(capturedAction?.surface, "admin");
  }
});

test("registerRoutes builds workspace action input from explicit config and scope support", async () => {
  const workspaceScopeSupport = createWorkspaceServerScopeSupport();
  const testApp = createAssistantTestApp({
    workspaceScopeSupport
  });

  registerRoutes(testApp.router, { config: createAssistantAppConfig(), workspaceScopeSupport });
  const routes = testApp.router.list();

  const route = findRoute(routes, {
    method: "GET",
    path: "/api/w/:workspaceSlug/assistant/:surfaceId/conversations"
  });

  assert.ok(route, "Expected workspace assistant conversations route to be registered.");

  let capturedAction = null;
  const reply = {
    statusCode: 0,
    payload: null,
    code(statusCode) {
      this.statusCode = statusCode;
      return this;
    },
    send(payload) {
      this.payload = payload;
      return this;
    }
  };

  await route.handler(
    {
      headers: {
        "x-jskit-surface": "admin"
      },
      input: {
        params: {
          workspaceSlug: "acme",
          surfaceId: "admin"
        },
        query: {
          limit: 20
        }
      },
      executeAction: async (action) => {
        capturedAction = action;
        return {
          entries: [],
          pagination: {
            cursor: null,
            nextCursor: null,
            limit: 20,
            hasMore: false
          }
        };
      }
    },
    reply
  );

  assert.equal(reply.statusCode, 200);
  assert.equal(capturedAction?.surface, "admin");
  assert.equal(capturedAction?.input?.targetSurfaceId, "admin");
  assert.equal(capturedAction?.input?.workspaceSlug, "acme");
});

test("registerRoutes returns clear AppError payload for pre-stream assistant failures", async () => {
  let capturedInput = null;
  const workspaceScopeSupport = createWorkspaceServerScopeSupport();
  const testApp = createAssistantTestApp({
    workspaceScopeSupport
  });

  registerRoutes(testApp.router, { config: createAssistantAppConfig(), workspaceScopeSupport });
  const routes = testApp.router.list();

  const route = findRoute(routes, {
    method: "POST",
    path: "/api/w/:workspaceSlug/assistant/:surfaceId/chat/stream"
  });

  assert.ok(route, "Expected workspace assistant chat stream route to be registered.");

  const reply = {
    statusCode: 0,
    payload: null,
    raw: {
      on() {},
      off() {}
    },
    code(statusCode) {
      this.statusCode = statusCode;
      return this;
    },
    send(payload) {
      this.payload = payload;
      return this;
    },
    header() {
      return this;
    }
  };

  await route.handler(
    {
      raw: {
        on() {},
        off() {}
      },
      headers: {
        "x-jskit-surface": "admin"
      },
      input: {
        params: {
          workspaceSlug: "acme",
          surfaceId: "admin"
        },
        body: {
          messageId: "msg_1",
          input: "hello"
        }
      },
      executeAction: async ({ input }) => {
        capturedInput = input;
        throw new AppError(503, "Assistant provider is not configured.", { code: "assistant.runtime.provider.notConfigured" });
      }
    },
    reply
  );

  assert.equal(reply.statusCode, 503);
  assert.deepEqual(reply.payload, {
    error: "Assistant provider is not configured.",
    code: "assistant.runtime.provider.notConfigured",
    params: {}
  });
  assert.deepEqual(capturedInput, {
    targetSurfaceId: "admin",
    workspaceSlug: "acme",
    messageId: "msg_1",
    input: "hello"
  });

  // Coded conversation failures keep their per-sentence messageCode, like the kernel payload.
  const busy = Object.assign(new Error("Wait for the current turn."), {
    code: "conversation_busy", statusCode: 409, messageCode: "assistant.conversation.waitForTurn", messageParams: {}
  });
  const hidden = Object.assign(new Error("Private storage detail."), {
    code: "conversation_storage_unavailable", statusCode: 503, messageCode: "assistant.conversation.private", messageParams: {}
  });
  for (const [failure, status, payload] of [
    [busy, 409, { error: busy.message, code: "conversation_busy", params: {}, messageCode: busy.messageCode, messageParams: {} }],
    [hidden, 503, { error: "Internal server error.", code: "conversation_storage_unavailable", params: {} }]
  ]) {
    await route.handler({
      raw: { on() {}, off() {} },
      headers: { "x-jskit-surface": "admin" },
      input: { params: { workspaceSlug: "acme", surfaceId: "admin" }, body: { messageId: "msg_2", input: "hello" } },
      executeAction: async () => { throw failure; }
    }, reply);
    assert.equal(reply.statusCode, status);
    assert.deepEqual(reply.payload, payload);
  }
});

test("chat service uses explicit app config when conversations are listed", async () => {
  const chatService = createChatService({
    turnRequests: createMemoryTurnRequests(),
    turnLeases: createMemoryTurnLeases(),
    aiClientFactory: {
      resolveClient() {
        throw new Error("resolveClient should not be called when listing conversations.");
      }
    },
    transcriptService: {
      async listConversationsForUser(assistantSurface, workspace, actor, query, options = {}) {
        return {
          assistantSurface,
          workspace,
          actor,
          query,
          options
        };
      }
    },
    serviceToolCatalog: {},
    assistantConfigService: {},
    appConfig: createAssistantAppConfig(),
    workspaceScopeSupport: createWorkspaceServerScopeSupport()
  });

  const response = await chatService.listConversations(
    {
      limit: 20
    },
    {
      input: {
        targetSurfaceId: "admin",
        workspaceSlug: "acme"
      },
      context: {
        actor: {
          authenticated: true,
          userId: 42
        },
        workspace: {
          id: 7,
          slug: "acme"
        }
      }
    }
  );

  assert.equal(response.assistantSurface.targetSurfaceId, "admin");
  assert.equal(response.workspace.slug, "acme");
});

test("chat service rejects workspace-scoped assistant surfaces when workspace support is unavailable", async () => {
  const chatService = createChatService({
    turnRequests: createMemoryTurnRequests(),
    turnLeases: createMemoryTurnLeases(),
    aiClientFactory: {
      resolveClient() {
        throw new Error("resolveClient should not be called when listing conversations.");
      }
    },
    transcriptService: {
      async listConversationsForUser() {
        throw new Error("listConversationsForUser should not be called without workspace support.");
      }
    },
    serviceToolCatalog: {},
    assistantConfigService: {},
    appConfig: createAssistantAppConfig()
  });

  await assert.rejects(
    () =>
      chatService.listConversations(
        {
          limit: 20
        },
        {
          input: {
            targetSurfaceId: "admin",
            workspaceSlug: "acme"
          },
          context: {
            actor: {
              authenticated: true,
              userId: 42
            }
          }
        }
      ),
    /workspace server scope support/
  );
});

test("registerRoutes omits workspace assistant routes when workspace scope support is unavailable", () => {
  const testApp = createAssistantTestApp({
    workspaceScopeSupport: null
  });

  registerRoutes(testApp.router, { config: createAssistantAppConfig() });
  const routes = testApp.router.list();

  assert.equal(
    routes.some((entry) => entry.path.startsWith("/api/w/:workspaceSlug/assistant/")),
    false
  );
  assert.equal(
    routes.some((entry) => entry.path.startsWith("/api/assistant/")),
    true
  );
});
