import assert from "node:assert/strict";
import test from "node:test";
import { readSingleMultipartFile } from "@jskit-ai/uploads-runtime/server/multipart/readSingleMultipartFile";
import { createRouter } from "../../kernel/server/http/lib/router.js";
import { validateOperationSection } from "../../http-runtime/src/shared/validators/operationValidation.js";
import { userProfileContract } from "../src/shared/resources/userProfileResource.js";
import { registerAccountProfileRoutes } from "../src/server/accountProfile/accountProfileRoutes.js";
import { resolveAvatarPolicy } from "../src/shared/avatarPolicy.js";
import { registerAccountPreferencesRoutes } from "../src/server/accountPreferences/accountPreferencesRoutes.js";
import { registerAccountNotificationsRoutes } from "../src/server/accountNotifications/accountNotificationsRoutes.js";
import { registerAccountSecurityRoutes } from "../src/server/accountSecurity/accountSecurityRoutes.js";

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

async function registerRoutes({
  authService = {}
} = {}) {
  const router = createRouter();
  const accountProfileService = {
    async readAvatar() {
      return {
        mimeType: "image/png",
        buffer: Buffer.from([])
      };
    }
  };
  registerAccountProfileRoutes(router, {
    accountProfileService,
    authService,
    uploads: { readSingleMultipartFile },
    avatars: resolveAvatarPolicy({})
  });
  registerAccountPreferencesRoutes(router);
  registerAccountNotificationsRoutes(router);
  registerAccountSecurityRoutes(router, { authService });

  return router.list();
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

test("users-core boot mounts account routes without workspace routes", async () => {
  const routes = await registerRoutes();
  const settingsRoute = findRoute(routes, { method: "GET", path: "/api/settings" });
  const profileRoute = findRoute(routes, { method: "PATCH", path: "/api/settings/profile" });
  const preferencesRoute = findRoute(routes, { method: "PATCH", path: "/api/settings/preferences" });
  const notificationsRoute = findRoute(routes, { method: "PATCH", path: "/api/settings/notifications" });

  assert.equal(settingsRoute?.path, "/api/settings");
  assert.equal(profileRoute?.path, "/api/settings/profile");
  assert.equal(preferencesRoute?.path, "/api/settings/preferences");
  assert.equal(notificationsRoute?.path, "/api/settings/notifications");
  assert.equal(settingsRoute?.transport?.kind, "jsonapi-resource");
  assert.equal(profileRoute?.transport?.kind, "jsonapi-resource");
  assert.equal(preferencesRoute?.transport?.kind, "jsonapi-resource");
  assert.equal(notificationsRoute?.transport?.kind, "jsonapi-resource");
  assert.equal(settingsRoute?.schema?.response?.[200]?.required?.[0], "data");
  assert.equal(profileRoute?.schema?.body?.required?.[0], "data");
  assert.equal(profileRoute?.schema?.response?.[200]?.required?.[0], "data");
  assert.equal(
    profileRoute?.schema?.body?.definitions?.["user-profilesRequestResource"]?.properties?.type?.const,
    "user-profiles"
  );
  assert.equal(
    settingsRoute?.schema?.response?.[200]?.definitions?.["user-settingsSuccessResource"]?.properties?.type?.const,
    "user-settings"
  );
  assert.equal(
    typeof findRoute(routes, { method: "GET", path: "/api/settings/security/oauth/:provider/start" })?.schema?.response?.[302],
    "object"
  );
  assert.equal(findRoute(routes, { method: "GET", path: "/api/workspaces" }), null);
  assert.equal(findRoute(routes, { method: "GET", path: "/api/w/:workspaceSlug/settings" }), null);
});

test("account route handlers build action input from request.input", async () => {
  const routes = await registerRoutes({
    authService: {
      writeSessionCookies() {}
    }
  });
  const calls = [];
  const executeAction = async (payload) => {
    calls.push(payload);
    if (payload.actionId === "settings.security.oauth.link.start") {
      return { url: "/oauth/link" };
    }
    if (payload.actionId === "settings.profile.update") {
      return { response: { __jskitJsonApiResult: true, kind: "data", value: {} }, session: null };
    }
    if (payload.actionId === "settings.security.password.change") {
      return { response: { __jskitJsonApiResult: true, kind: "meta", value: { message: "ok" } }, session: null };
    }
    return {};
  };

  await findRoute(routes, { method: "PATCH", path: "/api/settings/profile" }).handler(
    createActionRequest({
      input: { body: { displayName: "Merc" } },
      executeAction
    }),
    createReplyDouble()
  );
  await findRoute(routes, { method: "PATCH", path: "/api/settings/preferences" }).handler(
    createActionRequest({
      input: { body: { locale: "en-US" } },
      executeAction
    }),
    createReplyDouble()
  );
  await findRoute(routes, { method: "PATCH", path: "/api/settings/notifications" }).handler(
    createActionRequest({
      input: { body: { email: true } },
      executeAction
    }),
    createReplyDouble()
  );
  await findRoute(routes, { method: "POST", path: "/api/settings/security/change-password" }).handler(
    createActionRequest({
      input: {
        body: {
          currentPassword: "old-password",
          newPassword: "new-password-123",
          confirmPassword: "new-password-123"
        }
      },
      executeAction
    }),
    createReplyDouble()
  );
  await findRoute(routes, { method: "PATCH", path: "/api/settings/security/methods/password" }).handler(
    createActionRequest({
      input: { body: { enabled: true } },
      executeAction
    }),
    createReplyDouble()
  );
  const oauthReply = createReplyDouble();
  await findRoute(routes, { method: "GET", path: "/api/settings/security/oauth/:provider/start" }).handler(
    createActionRequest({
      input: {
        params: { provider: "github" },
        query: { returnTo: "/app/settings" }
      },
      executeAction
    }),
    oauthReply
  );
  await findRoute(routes, { method: "DELETE", path: "/api/settings/security/oauth/:provider" }).handler(
    createActionRequest({
      input: { params: { provider: "github" } },
      executeAction
    }),
    createReplyDouble()
  );
  await findRoute(routes, { method: "POST", path: "/api/settings/security/logout-others" }).handler(
    createActionRequest({
      executeAction
    }),
    createReplyDouble()
  );

  assert.deepEqual(calls[0].input, { displayName: "Merc" });
  assert.deepEqual(calls[1].input, { locale: "en-US" });
  assert.deepEqual(calls[2].input, { email: true });
  assert.deepEqual(calls[3].input, {
    currentPassword: "old-password",
    newPassword: "new-password-123",
    confirmPassword: "new-password-123"
  });
  assert.deepEqual(calls[4].input, { enabled: true });
  assert.deepEqual(calls[5].input, { provider: "github", returnTo: "/app/settings" });
  assert.equal(oauthReply.redirectedTo, "/oauth/link");
  assert.deepEqual(calls[6].input, { provider: "github" });
  assert.equal(calls[7].actionId, "settings.security.sessions.logout_others");
});

test("starting a provider link lets the auth service bind the attempt to the browser", async () => {
  const written = [];
  const routes = await registerRoutes({
    authService: {
      writeOAuthStartCookies(reply, result) {
        written.push({ reply, result });
      }
    }
  });
  const reply = createReplyDouble();
  const result = { url: "https://github.test/authorize", attempt: "browser-key" };
  await findRoute(routes, { method: "GET", path: "/api/settings/security/oauth/:provider/start" }).handler(
    createActionRequest({
      input: { params: { provider: "github" }, query: {} },
      executeAction: async () => result
    }),
    reply
  );
  assert.deepEqual(written, [{ reply, result }]);
  assert.equal(reply.redirectedTo, "https://github.test/authorize");
});

test("account route handlers preserve omitted optional action fields", async () => {
  const routes = await registerRoutes();
  const calls = [];
  const executeAction = async (payload) => {
    calls.push(payload);
    if (payload.actionId === "settings.security.oauth.link.start") {
      return { url: "/oauth/link" };
    }
    if (payload.actionId === "settings.profile.avatar.upload") {
      return { __jskitJsonApiResult: true, kind: "data", value: {} };
    }
    return {};
  };

  await findRoute(routes, { method: "GET", path: "/api/settings/security/oauth/:provider/start" }).handler(
    createActionRequest({
      input: {
        params: { provider: "github" },
        query: {}
      },
      executeAction
    }),
    createReplyDouble()
  );

  const avatarStream = {};
  await findRoute(routes, { method: "POST", path: "/api/settings/profile/avatar" }).handler(
    createActionRequest({
      file: async () => ({
        fieldname: "avatar",
        filename: "avatar.png",
        mimetype: "image/png",
        encoding: "7bit",
        file: avatarStream,
        fields: {}
      }),
      executeAction
    }),
    createReplyDouble()
  );

  assert.deepEqual(calls[0].input, { provider: "github" });
  assert.equal(Object.hasOwn(calls[0].input, "returnTo"), false);
  assert.deepEqual(calls[1].input, {
    stream: avatarStream,
    mimeType: "image/png",
    fileName: "avatar.png"
  });
  assert.equal(Object.hasOwn(calls[1].input, "uploadDimension"), false);
});

test("account settings jsonapi transport resolves response resource id from request user", async () => {
  const routes = await registerRoutes();
  const settingsRoute = findRoute(routes, { method: "GET", path: "/api/settings" });

  const document = settingsRoute.transport.response(
    {
      __jskitJsonApiResult: true,
      kind: "data",
      value: {
        profile: {
          displayName: "Merc"
        },
        security: {},
        preferences: {},
        notifications: {}
      }
    },
    {
      request: {
        user: {
          id: 42
        }
      },
      statusCode: 200
    }
  );

  assert.deepEqual(document, {
    data: {
      type: "user-settings",
      id: "42",
      attributes: {
        profile: {
          displayName: "Merc"
        },
        security: {},
        preferences: {},
        notifications: {}
      }
    }
  });

  // A response with no signed-in user has no id to give the record.
  assert.throws(
    () => settingsRoute.transport.response(
      { __jskitJsonApiResult: true, kind: "data", value: { profile: {}, security: {}, preferences: {}, notifications: {} } },
      { request: {}, statusCode: 200 }
    ),
    { message: "JSON:API account settings response requires request.user.id." }
  );
});

test("avatar upload operation accepts the internal multipart stream field", () => {
  const parsed = validateOperationSection({
    operation: userProfileContract.operations.avatarUpload,
    section: "body",
    value: {
      stream: {},
      mimeType: "image/png",
      fileName: "avatar.png"
    }
  });

  assert.equal(parsed.ok, true);
  assert.equal(parsed.value.mimeType, "image/png");
  assert.equal(parsed.value.fileName, "avatar.png");
});

test("asking for an address confirmation link is a rate-limited signed-in POST that sends the action's meta answer", async () => {
  const routes = await registerRoutes();
  const route = findRoute(routes, { method: "POST", path: "/api/settings/security/email/confirm" });
  assert.ok(route, "POST /api/settings/security/email/confirm is registered");
  assert.equal(route.auth, "required");
  assert.equal(route.actionId, "settings.security.email.confirm");
  assert.equal(route.transport?.kind, "jsonapi-resource");
  // Each request sends an email, so a few in fifteen minutes.
  assert.deepEqual(route.rateLimit, { max: 5, timeWindowMs: 15 * 60_000 });

  const calls = [];
  const response = { __jskitJsonApiResult: true, kind: "meta", value: { ok: true, message: "Confirmation link sent.", email: "ada@example.com" } };
  const reply = createReplyDouble();
  await route.handler(
    createActionRequest({
      input: { body: {} },
      executeAction: async (payload) => {
        calls.push(payload);
        return response;
      }
    }),
    reply
  );
  assert.deepEqual(calls, [{ actionId: "settings.security.email.confirm", input: {} }]);
  assert.equal(reply.statusCode, 200);
  assert.equal(reply.payload, response);
});
