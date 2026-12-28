import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";

import { createAuthExtensions } from "../src/server/authExtensions.js";
import { createAuthPolicy } from "../src/server/authPolicy.js";
import { authPolicyPlugin } from "../src/server/lib/index.js";

const ROLE_PERMISSIONS = Object.freeze({
  owner: ["*"],
  editor: ["crud.labels.*"],
  viewer: ["crud.labels.list", "crud.labels.view"]
});

async function createApp(t) {
  const extensions = createAuthExtensions();
  extensions.registerPolicyContextResolver({
    resolverId: "test.roles",
    async resolveAuthPolicyContext({ request }) {
      return { permissions: ROLE_PERMISSIONS[request.headers["x-role"]] ?? [] };
    }
  });
  const policy = createAuthPolicy({
    authService: {
      async authenticateRequest() {
        return { authenticated: true, actor: { id: 1 }, transientFailure: false };
      }
    },
    extensions,
    env: { APP_ENV: "test" }
  });

  const app = Fastify();
  t.after(() => app.close());
  await authPolicyPlugin(policy, policy.options)(app);
  app.get("/api/labels/1/edit", {
    config: { authPolicy: "required", permission: "crud.labels.update" }
  }, () => ({ allowed: true }));
  return app;
}

test("a route permission is satisfied by the grant \"*\" and by a grant ending in \".*\", as action permissions are", async (t) => {
  const app = await createApp(t);

  for (const role of ["owner", "editor"]) {
    const response = await app.inject({ method: "GET", url: "/api/labels/1/edit", headers: { "x-role": role } });
    assert.equal(response.statusCode, 200, `${role} holds a grant covering crud.labels.update`);
    assert.deepEqual(response.json(), { allowed: true });
  }

  const denied = await app.inject({ method: "GET", url: "/api/labels/1/edit", headers: { "x-role": "viewer" } });
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.json().code, "auth.policy.permissionDenied");
});

function policyOptions(env) {
  return createAuthPolicy({ authService: {}, extensions: createAuthExtensions(), env }).options;
}

test("the auth policy signs links with AUTH_LINK_SECRET, a key of its own in development, and none in staging or production without it", () => {
  assert.equal(policyOptions({ APP_ENV: "production", AUTH_LINK_SECRET: " configured-secret " }).linkSecret, "configured-secret");
  assert.equal(policyOptions({ APP_ENV: "staging" }).linkSecret, "");
  assert.equal(policyOptions({ APP_ENV: "production", AUTH_LINK_SECRET: "   " }).linkSecret, "");
  const development = policyOptions({ APP_ENV: "development" }).linkSecret;
  assert.match(development, /^[A-Za-z0-9_-]{43}$/u, "32 random bytes, base64url");
  assert.notEqual(policyOptions({ APP_ENV: "test" }).linkSecret, development, "each process makes its own");
});

test("the auth policy's CSRF cookie follows AUTH_CSRF_COOKIE_SECURE when set, and its unsafe methods AUTH_CSRF_UNSAFE_METHODS", () => {
  assert.deepEqual(policyOptions({ APP_ENV: "production" }).csrfCookieOpts, { sameSite: "lax" });
  assert.deepEqual(policyOptions({ APP_ENV: "production", AUTH_CSRF_COOKIE_SECURE: "false" }).csrfCookieOpts, {
    sameSite: "lax",
    secure: false
  });
  assert.deepEqual(
    policyOptions({ APP_ENV: "development", AUTH_CSRF_COOKIE_SECURE: "yes", AUTH_COOKIE_SAME_SITE: "strict" }).csrfCookieOpts,
    { sameSite: "strict", secure: true }
  );
  assert.equal(policyOptions({ APP_ENV: "test", AUTH_CSRF_UNSAFE_METHODS: " " }).unsafeMethods, undefined);
  assert.deepEqual(policyOptions({ APP_ENV: "test", AUTH_CSRF_UNSAFE_METHODS: "POST, DELETE ,," }).unsafeMethods, [
    "POST",
    "DELETE"
  ]);
});
