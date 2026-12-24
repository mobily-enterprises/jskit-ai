import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { createFakeFastifyPolicyRuntime } from "../../../tooling/testUtils/fakeFastify.mjs";

import { authPolicyPlugin } from "../src/server/lib/index.js";

test("auth policy protects real Fastify requests with CSRF", async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  await authPolicyPlugin({
    async resolveActor() {
      return { authenticated: false, actor: null, transientFailure: false };
    },
    hasPermission() {
      return false;
    }
  }, { appEnv: "test" })(app);

  app.get("/api/csrf", { config: { authPolicy: "public" } }, (_request, reply) => ({
    token: reply.generateCsrf()
  }));
  app.post("/api/write", { config: { authPolicy: "public" } }, () => ({ accepted: true }));

  const missingToken = await app.inject({ method: "POST", url: "/api/write" });
  assert.equal(missingToken.statusCode, 403);

  const csrf = await app.inject({ method: "GET", url: "/api/csrf" });
  assert.equal(csrf.statusCode, 200);
  const cookies = Object.fromEntries(csrf.cookies.map(({ name, value }) => [name, value]));
  const accepted = await app.inject({
    method: "POST",
    url: "/api/write",
    cookies,
    headers: { "x-csrf-token": csrf.json().token }
  });
  assert.equal(accepted.statusCode, 200);
  assert.deepEqual(accepted.json(), { accepted: true });

  const invalidToken = await app.inject({
    method: "POST", url: "/api/write", cookies, headers: { "x-csrf-token": "invalid" }
  });
  assert.equal(invalidToken.statusCode, 403);
});

test("production CSRF secrets live in a host-only __Host- cookie a sibling host cannot plant", async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  await authPolicyPlugin({
    async resolveActor() {
      return { authenticated: false, actor: null, transientFailure: false };
    },
    hasPermission() {
      return false;
    }
  }, { appEnv: "production" })(app);
  app.get("/api/csrf", { config: { authPolicy: "public" } }, (_request, reply) => ({ token: reply.generateCsrf() }));
  app.post("/api/write", { config: { authPolicy: "public" } }, () => ({ accepted: true }));

  const csrf = await app.inject({ method: "GET", url: "/api/csrf" });
  const [secretCookie] = csrf.cookies;
  assert.equal(secretCookie.name, "__Host-_csrf");
  assert.equal(secretCookie.path, "/");
  assert.equal(secretCookie.secure, true);
  assert.equal(secretCookie.domain, undefined);
  const token = csrf.json().token;
  const accepted = await app.inject({
    method: "POST", url: "/api/write", cookies: { "__Host-_csrf": secretCookie.value }, headers: { "x-csrf-token": token }
  });
  assert.equal(accepted.statusCode, 200);
  // A secret tossed under the old, unprefixed name is never read.
  const tossed = await app.inject({
    method: "POST", url: "/api/write", cookies: { _csrf: secretCookie.value }, headers: { "x-csrf-token": token }
  });
  assert.equal(tossed.statusCode, 403);
});

test("requires resolveActor and hasPermission dependencies", () => {
  assert.throws(() => authPolicyPlugin(), /resolveActor is required/);
  assert.throws(() => authPolicyPlugin({ resolveActor() {} }), /hasPermission is required/);
});

test("resolves csrf token headers and skips auth for non-api/public routes", async () => {
  let actorCalls = 0;
  const { fastify, state } = createFakeFastifyPolicyRuntime();
  const registerPlugin = authPolicyPlugin(
    {
      async resolveActor() {
        actorCalls += 1;
        return {
          authenticated: false,
          actor: null,
          transientFailure: false
        };
      },
      hasPermission() {
        return true;
      }
    },
    {
      appEnv: "test"
    }
  );

  await registerPlugin(fastify);
  assert.ok(state.hooks.preValidation);
  assert.ok(state.csrfOptions);
  const getToken = state.csrfOptions.getToken;
  assert.equal(getToken({ headers: { "csrf-token": "a" } }), "a");
  assert.equal(getToken({ headers: { "x-csrf-token": "b" } }), "b");
  assert.equal(getToken({ headers: { "x-xsrf-token": "c" } }), "c");
  assert.equal(getToken({ headers: {} }), null);

  await state.hooks.preValidation({ method: "GET", raw: { url: "/health" }, routeOptions: {} }, {});
  await state.hooks.preValidation(
    {
      method: "GET",
      raw: { url: "/api/public" },
      routeOptions: {
        config: {
          authPolicy: "public"
        }
      }
    },
    {}
  );
  assert.equal(actorCalls, 0);
});

test("propagates csrf callback error", async () => {
  const { fastify, state } = createFakeFastifyPolicyRuntime({
    csrfHandler(_request, _reply, done) {
      done(new Error("csrf callback failed"));
    }
  });

  const registerPlugin = authPolicyPlugin({
    async resolveActor() {
      return {
        authenticated: false,
        actor: null,
        transientFailure: false
      };
    },
    hasPermission() {
      return true;
    }
  }, { appEnv: "test" });

  await registerPlugin(fastify);
  await assert.rejects(
    () =>
      state.hooks.preValidation(
        {
          method: "POST",
          raw: { url: "/api/public-action" },
          routeOptions: {
            config: {
              authPolicy: "public"
            }
          },
          headers: {}
        },
        {}
      ),
    /csrf callback failed/
  );
});

test("enforces own policy owner checks and invalid policy guard", async () => {
  const denyEvents = [];
  const { fastify, state } = createFakeFastifyPolicyRuntime();
  const registerPlugin = authPolicyPlugin({
    async resolveActor(request) {
      if (request.headers?.["x-profile"] === "null") {
        return {
          authenticated: true,
          actor: null,
          transientFailure: false
        };
      }

      return {
        authenticated: true,
        actor: {
          id: 7
        },
        transientFailure: false
      };
    },
    hasPermission() {
      return true;
    },
    onPolicyDenied(event) {
      denyEvents.push(event);
    }
  }, { appEnv: "test" });

  await registerPlugin(fastify);

  await assert.rejects(
    () =>
      state.hooks.preValidation(
        {
          method: "GET",
          raw: { url: "/api/own-a" },
          headers: { "x-profile": "null" },
          routeOptions: {
            config: {
              authPolicy: "own",
              ownerResolver({ user }) {
                assert.equal(user, null);
                return 1;
              }
            }
          }
        },
        {}
      ),
    /Route owner could not be resolved/
  );

  await assert.rejects(
    () =>
      state.hooks.preValidation(
        {
          method: "GET",
          raw: { url: "/api/own-b" },
          headers: {},
          params: { id: 99 },
          routeOptions: {
            config: {
              authPolicy: "own",
              ownerParam: "id",
              userField: "id"
            }
          }
        },
        {}
      ),
    /Forbidden/
  );

  await assert.rejects(
    () =>
      state.hooks.preValidation(
        {
          method: "GET",
          raw: { url: "/api/bad-policy" },
          headers: {},
          routeOptions: {
            config: {
              authPolicy: "unknown-policy"
            }
          }
        },
        {}
      ),
    /Invalid route auth policy configuration/
  );

  assert.deepEqual(
    denyEvents.map((event) => event.reason),
    ["owner_unresolved", "forbidden_owner_mismatch", "invalid_auth_policy"]
  );
});

test("enforces permission checks and resolves workspace context when requested", async () => {
  const denyEvents = [];
  const { fastify, state } = createFakeFastifyPolicyRuntime();
  const registerPlugin = authPolicyPlugin({
    async resolveActor() {
      return {
        authenticated: true,
        actor: {
          id: 7
        },
        transientFailure: false
      };
    },
    async resolveContext() {
      return {
        workspace: {
          id: 11
        },
        membership: {
          roleSid: "member"
        },
        permissions: []
      };
    },
    hasPermission({ permission, permissions }) {
      return Array.isArray(permissions) && permissions.includes(permission);
    },
    onPolicyDenied(event) {
      denyEvents.push(event);
    }
  }, { appEnv: "test" });

  await registerPlugin(fastify);
  await assert.rejects(
    () =>
      state.hooks.preValidation(
        {
          method: "GET",
          raw: { url: "/api/workspace/projects" },
          routeOptions: {
            config: {
              authPolicy: "required",
              contextPolicy: "required",
              permission: "projects.read"
            }
          }
        },
        {}
      ),
    /Forbidden/
  );

  assert.deepEqual(denyEvents.map((event) => event.reason), ["forbidden_permission"]);
});

test("each policy refusal carries its own code next to the English", async () => {
  const { fastify, state } = createFakeFastifyPolicyRuntime();
  let resolution = { authenticated: true, actor: { id: 7 }, transientFailure: false };
  await authPolicyPlugin({
    async resolveActor() {
      return resolution;
    },
    hasPermission() {
      return false;
    }
  }, { appEnv: "test" })(fastify);

  async function refusal(config, params = {}) {
    try {
      await state.hooks.preValidation({ method: "GET", raw: { url: "/api/x" }, headers: {}, params, routeOptions: { config } }, {});
    } catch (error) {
      return { status: error.statusCode, message: error.message, code: error.code };
    }
    return null;
  }

  assert.deepEqual(await refusal({ authPolicy: "own", ownerParam: "id" }), {
    status: 400, message: "Route owner could not be resolved.", code: "auth.policy.ownerUnresolved"
  });
  assert.deepEqual(await refusal({ authPolicy: "own", ownerParam: "id", userField: "id" }, { id: 9 }), {
    status: 403, message: "Forbidden.", code: "auth.policy.ownerMismatch"
  });
  assert.deepEqual(await refusal({ authPolicy: "bogus" }), {
    status: 500, message: "Invalid route auth policy configuration.", code: "auth.policy.invalidConfiguration"
  });
  assert.deepEqual(await refusal({ authPolicy: "required", permission: "x.read" }), {
    status: 403, message: "Forbidden.", code: "auth.policy.permissionDenied"
  });
  resolution = { authenticated: false, actor: null, transientFailure: false };
  assert.deepEqual(await refusal({ authPolicy: "required" }), {
    status: 401, message: "Authentication required.", code: "auth.session.required"
  });
  resolution = { authenticated: false, actor: null, transientFailure: true };
  assert.deepEqual(await refusal({ authPolicy: "required" }), {
    status: 503, message: "Authentication service temporarily unavailable. Please retry.", code: "auth.session.unavailable"
  });
});

test("a bearer route signs in by the Authorization header alone, takes no CSRF token, and refuses in the provider's words", async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const credentialsSeen = [];
  const REFUSED = { status: 403, code: "auth.serviceKey.actAsInactive", message: "User \"9\" is disabled, so nothing may act as them." };
  await authPolicyPlugin({
    async resolveActor(request) {
      credentialsSeen.push(request.authCredentials);
      const header = String(request.headers.authorization || "");
      if (request.authCredentials === "bearer" && header === "Bearer good") {
        return { authenticated: true, actor: { id: "7" }, credentials: "bearer", via: { userId: "1", name: "Mercbot", keyId: "svk_1", kind: "service-key" } };
      }
      // A person's own user key, acting as them: the key's user is the actor.
      if (request.authCredentials === "bearer" && header === "Bearer own") {
        return { authenticated: true, actor: { id: "7" }, credentials: "bearer", via: { userId: "7", name: "Anna", keyId: "usk_1", kind: "user-key" } };
      }
      if (request.authCredentials === "bearer" && header === "Bearer odd-kind") {
        return { authenticated: true, actor: { id: "7" }, credentials: "bearer", via: { userId: "1", name: "Mercbot", kind: "admin" } };
      }
      if (header === "Bearer inactive") return { authenticated: false, refusal: REFUSED };
      if (header === "Bearer odd") return { authenticated: false, refusal: { status: 500, code: "x", message: "Odd." } };
      // A provider that signs requests in by cookies alone, whatever the route takes.
      if (header === "Bearer from-cookies") return { authenticated: true, actor: { id: "8" } };
      return { authenticated: false, actor: null };
    },
    hasPermission() {
      return true;
    }
  }, { appEnv: "test" })(app);
  app.post("/api/mcp", { config: { authPolicy: "required", credentials: "bearer" } },
    (request) => ({ user: request.user.id, via: request.actingVia }));
  app.post("/api/write", { config: { authPolicy: "required" } }, (request) => ({ via: request.actingVia }));
  const post = (url, authorization) => app.inject({ method: "POST", url, headers: authorization ? { authorization } : {} });

  const signedIn = await post("/api/mcp", "Bearer good");
  assert.equal(signedIn.statusCode, 200, signedIn.body);
  assert.deepEqual(signedIn.json(), { user: "7", via: { userId: "1", name: "Mercbot", keyId: "svk_1", kind: "service-key" } });
  assert.deepEqual(credentialsSeen, ["bearer"]);
  const ownKey = await post("/api/mcp", "Bearer own");
  assert.equal(ownKey.statusCode, 200, ownKey.body);
  assert.deepEqual(ownKey.json(), { user: "7", via: { userId: "7", name: "Anna", keyId: "usk_1", kind: "user-key" } },
    "a user key acting as its own user still says which key acted");
  assert.deepEqual((await post("/api/mcp", "Bearer odd-kind")).json().via, { userId: "1", name: "Mercbot", keyId: "", kind: "service-key" },
    "a key of no known kind is read as a service key");
  credentialsSeen.length = 1;

  const anonymous = await post("/api/mcp");
  assert.equal(anonymous.statusCode, 401);
  assert.equal(anonymous.headers["www-authenticate"], "Bearer");
  const wrong = await post("/api/mcp", "Bearer expired");
  assert.equal(wrong.statusCode, 401);
  assert.equal(wrong.headers["www-authenticate"], 'Bearer error="invalid_token"');
  const inactive = await post("/api/mcp", "Bearer inactive");
  assert.equal(inactive.statusCode, 403);
  assert.equal(inactive.json().code, REFUSED.code);
  assert.equal(inactive.json().message, REFUSED.message, "Fastify's own error answer, which the app's API error handler words as error");
  assert.equal(inactive.headers["www-authenticate"], undefined, "only a 401 challenges");
  assert.equal((await post("/api/mcp", "Bearer odd")).statusCode, 401, "a refusal is 400, 401 or 403");
  assert.equal((await post("/api/mcp", "Bearer from-cookies")).statusCode, 401, "a cookie answer does not sign in a bearer route's caller");

  const cookieRoute = await post("/api/write", "Bearer good");
  assert.equal(cookieRoute.statusCode, 403, "a cookie route still asks for its CSRF token");
  assert.equal(cookieRoute.headers["www-authenticate"], undefined);
});

test("a route that takes cookies is never signed in by a bearer answer, whatever the provider does", async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  await authPolicyPlugin({
    // A provider that signs in by the Authorization header on every route, as no cookie route may be.
    async resolveActor(request) {
      return String(request.headers.authorization || "") === "Bearer good"
        ? { authenticated: true, actor: { id: "7" }, credentials: "bearer", via: { userId: "1", name: "Mercbot" } }
        : { authenticated: false, actor: null };
    },
    hasPermission() {
      return true;
    }
  }, { appEnv: "test" })(app);
  app.get("/api/me", { config: { authPolicy: "required" } }, (request) => ({ user: request.user?.id, via: request.actingVia }));
  app.get("/api/mcp", { config: { authPolicy: "required", credentials: "bearer" } }, (request) => ({ user: request.user.id }));

  const cookieRoute = await app.inject({ method: "GET", url: "/api/me", headers: { authorization: "Bearer good" } });
  assert.equal(cookieRoute.statusCode, 401, cookieRoute.body);
  assert.equal(cookieRoute.json().code, "auth.session.required");
  assert.equal(cookieRoute.headers["www-authenticate"], undefined, "a cookie route challenges no bearer");
  const bearerRoute = await app.inject({ method: "GET", url: "/api/mcp", headers: { authorization: "Bearer good" } });
  assert.equal(bearerRoute.statusCode, 200, "the same answer signs in the route that takes it");
});

test("an optional route knows a caller its session signs in and answers everyone else as a public route does", async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  await authPolicyPlugin({
    async resolveActor(request) {
      const session = String(request.headers["x-session"] || "");
      if (session === "down") return { authenticated: false, actor: null, transientFailure: true };
      return session === "ada" ? { authenticated: true, actor: { id: "7", email: "ada@example.com" } } : { authenticated: false, actor: null };
    },
    hasPermission() {
      return true;
    }
  }, { appEnv: "test" })(app);
  app.get("/api/invite", { config: { authPolicy: "optional" } }, (request) => ({ user: request.user?.id ?? null }));

  const read = async (session) => {
    const response = await app.inject({ method: "GET", url: "/api/invite", headers: session ? { "x-session": session } : {} });
    return [response.statusCode, response.json().user];
  };
  assert.deepEqual(await read("ada"), [200, "7"], "the signed-in caller is known");
  assert.deepEqual(await read(""), [200, null], "a signed-out caller is answered, never refused");
  assert.deepEqual(await read("down"), [200, null], "a session that cannot be checked reads as signed out, not 503");
});

test("a ticket signs one stream in with its issuer's cookies, and a signed link only through its session and path", async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  await authPolicyPlugin({
    async resolveActor(request) {
      if (request.authCredentials === "link") {
        const { sessionId, userId } = request.linkedSession;
        // The session's user is the provider's ("p1"); the actor's id is the app profile's ("u1"), as with users-core.
        return sessionId === "s1" && userId === "p1"
          ? { authenticated: true, actor: { id: "u1", providerUserId: userId }, credentials: "link", sessionId }
          : { authenticated: false, actor: null };
      }
      return request.cookies.sid === "s1"
        ? { authenticated: true, actor: { id: "u1", providerUserId: "p1" }, credentials: "cookies", sessionId: "s1" }
        : { authenticated: false, actor: null };
    },
    hasPermission() {
      return true;
    }
  }, { appEnv: "test", linkSecret: "test-link-secret" })(app);

  app.get("/api/ticket", { config: { authPolicy: "required" } }, async (request) => ({
    ticket: await request.issueConnectionTicket("events")
  }));
  app.get("/api/link", { config: { authPolicy: "required" } }, (request) => ({
    url: request.signLink("/api/files/7")
  }));
  app.get("/api/events", { config: { authPolicy: "required" } }, (request) => ({ user: request.user.id }));
  app.get("/api/files/:id", { config: { authPolicy: "required" } }, (request) => ({
    user: request.user.id,
    credentials: request.authCredentials
  }));
  app.get("/api/files-public", { config: { authPolicy: "public" } }, () => ({ ok: true }));

  const { ticket } = (await app.inject({ method: "GET", url: "/api/ticket", cookies: { sid: "s1" } })).json();
  const stream = await app.inject({ method: "GET", url: `/api/events?jskit_ticket=${ticket}` });
  assert.equal(stream.statusCode, 200);
  assert.deepEqual(stream.json(), { user: "u1" });
  const reused = await app.inject({ method: "GET", url: `/api/events?jskit_ticket=${ticket}` });
  assert.equal(reused.statusCode, 401);
  assert.equal(reused.json().code, "auth.ticket.invalid");

  const signedOut = await app.inject({ method: "GET", url: "/api/files/7" });
  assert.equal(signedOut.statusCode, 401);

  const { url } = (await app.inject({ method: "GET", url: "/api/link", cookies: { sid: "s1" } })).json();
  const opened = await app.inject({ method: "GET", url });
  assert.equal(opened.statusCode, 200);
  assert.deepEqual(opened.json(), { user: "u1", credentials: "link" });

  const token = new URL(url, "http://local").searchParams.get("jskit_link");
  const otherPath = await app.inject({ method: "GET", url: `/api/files/8?jskit_link=${token}` });
  assert.equal(otherPath.statusCode, 401);
  assert.equal(otherPath.json().code, "auth.link.invalid");
  const tampered = await app.inject({ method: "GET", url: `/api/files/7?jskit_link=${token.slice(0, -2)}xx` });
  assert.equal(tampered.statusCode, 401);
});

test("signed links need a secret and a signed-in session", async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  await authPolicyPlugin({
    async resolveActor() {
      return { authenticated: false, actor: null };
    },
    hasPermission() {
      return true;
    }
  }, { appEnv: "test" })(app);
  app.get("/api/link", { config: { authPolicy: "public" } }, (request) => ({ url: request.signLink("/api/x") }));
  const unconfigured = await app.inject({ method: "GET", url: "/api/link" });
  assert.equal(unconfigured.statusCode, 503);
  assert.equal(unconfigured.json().code, "auth.link.unconfigured");

  const configured = Fastify();
  t.after(() => configured.close());
  await authPolicyPlugin({
    async resolveActor() {
      return { authenticated: false, actor: null };
    },
    hasPermission() {
      return true;
    }
  }, { appEnv: "test", linkSecret: "test-link-secret" })(configured);
  configured.get("/api/link", { config: { authPolicy: "public" } }, (request) => ({ url: request.signLink("/api/x") }));
  const signedOut = await configured.inject({ method: "GET", url: "/api/link" });
  assert.equal(signedOut.statusCode, 401);
  assert.equal(signedOut.json().code, "auth.link.signedOut");

  // Signed in with a session, but the provider names no user of its own (providerUserId): no link is signed.
  const noProviderUser = Fastify();
  t.after(() => noProviderUser.close());
  await authPolicyPlugin({
    async resolveActor() {
      return { authenticated: true, actor: { id: "u1" }, credentials: "cookies", sessionId: "s1" };
    },
    hasPermission() {
      return true;
    }
  }, { appEnv: "test", linkSecret: "test-link-secret" })(noProviderUser);
  noProviderUser.get("/api/link", { config: { authPolicy: "required" } }, (request) => ({ url: request.signLink("/api/x") }));
  const withoutProviderUser = await noProviderUser.inject({ method: "GET", url: "/api/link" });
  assert.equal(withoutProviderUser.statusCode, 401);
  assert.equal(withoutProviderUser.json().code, "auth.link.signedOut");
});
