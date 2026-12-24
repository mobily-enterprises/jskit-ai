import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { createAuthExtensions } from "../src/server/authExtensions.js";
import { createAuthPolicy } from "../src/server/authPolicy.js";
import { authPolicyPlugin } from "../src/server/lib/index.js";

const IOS = "capacitor://localhost";
const ANDROID = "https://localhost";

// An auth service whose answer follows the request's credentials, as local auth's does: an app's request is signed in
// by its token and answers credentials "app"; a cookie request by its cookie.
const authService = Object.freeze({
  async authenticateRequest(request) {
    if (request.authCredentials === "app") {
      return request.headers.authorization === "Bearer good"
        ? { authenticated: true, actor: { id: 7 }, credentials: "app", transientFailure: false }
        : { authenticated: false, actor: null, transientFailure: false };
    }
    if (request.headers.authorization === "Bearer good") {
      // A provider that wrongly answered "app" for a cookie request must not sign it in.
      return { authenticated: true, actor: { id: 7 }, credentials: "app", transientFailure: false };
    }
    return request.cookies.session === "browser"
      ? { authenticated: true, actor: { id: 8 }, transientFailure: false }
      : { authenticated: false, actor: null, transientFailure: false };
  }
});

async function createApp(t, env = {}) {
  const policy = createAuthPolicy({ authService, extensions: createAuthExtensions(), env: { APP_ENV: "test", ...env } });
  const app = Fastify();
  t.after(() => app.close());
  await authPolicyPlugin(policy, policy.options)(app);
  app.post("/api/notes", { config: { authPolicy: "required" } }, (request) => ({ userId: request.user.id }));
  app.get("/api/me", { config: { authPolicy: "required" } }, (request) => ({ userId: request.user.id }));
  app.post("/api/login", { config: { authPolicy: "public" } }, (request) => {
    request.appSession = request.authCredentials === "app" ? { accessToken: "a", refreshToken: "r", expiresIn: 900 } : null;
    return { ok: true };
  });
  // A route that hands over tokens whatever the request: only an app's answer may carry them.
  app.get("/api/always-tokens", { config: { authPolicy: "public" } }, (request) => {
    request.appSession = { accessToken: "a", refreshToken: "r", expiresIn: 900 };
    return { ok: true };
  });
  return app;
}

const appHeaders = (origin, token = "good") => ({ origin, "x-jskit-client": "app", authorization: `Bearer ${token}` });

test("an app's request is signed in by its token from an app origin, without a CSRF token", async (t) => {
  const app = await createApp(t);
  for (const origin of [IOS, ANDROID]) {
    const response = await app.inject({ method: "POST", url: "/api/notes", headers: appHeaders(origin) });
    assert.equal(response.statusCode, 200, origin);
    assert.deepEqual(response.json(), { userId: 7 });
  }
  const badToken = await app.inject({ method: "POST", url: "/api/notes", headers: appHeaders(IOS, "bad") });
  assert.equal(badToken.statusCode, 401);
  assert.equal(badToken.headers["www-authenticate"], 'Bearer error="invalid_token"');
});

test("an app's request from any other origin is refused, AUTH_APP_ORIGINS adding origins", async (t) => {
  const app = await createApp(t, { AUTH_APP_ORIGINS: "https://app.example.com" });
  for (const origin of ["https://evil.example", undefined]) {
    const headers = appHeaders(origin);
    if (origin === undefined) delete headers.origin;
    const response = await app.inject({ method: "POST", url: "/api/notes", headers });
    assert.equal(response.statusCode, 403, String(origin));
    assert.equal(response.json().code, "auth.app.originRefused");
  }
  const added = await app.inject({ method: "POST", url: "/api/notes", headers: appHeaders("https://app.example.com") });
  assert.equal(added.statusCode, 200);
});

test("a cookie request is unchanged: CSRF still guards it, and an app's token never signs it in", async (t) => {
  const app = await createApp(t);
  const withoutCsrf = await app.inject({ method: "POST", url: "/api/notes", cookies: { session: "browser" } });
  assert.equal(withoutCsrf.statusCode, 403, "a cookie request without a CSRF token is refused");
  const browser = await app.inject({ method: "GET", url: "/api/me", cookies: { session: "browser" } });
  assert.deepEqual(browser.json(), { userId: 8 }, "a browser's cookie still signs it in");
  const header = await app.inject({ method: "GET", url: "/api/me", headers: { authorization: "Bearer good" } });
  assert.equal(header.statusCode, 401, "an 'app' answer never signs a cookie request in");
});

test("an app's sign-in gets its tokens in the answer's body; a browser's does not", async (t) => {
  const app = await createApp(t);
  const fromApp = await app.inject({ method: "POST", url: "/api/login", headers: { origin: IOS, "x-jskit-client": "app" }, payload: {} });
  assert.deepEqual(fromApp.json(), { ok: true, appSession: { accessToken: "a", refreshToken: "r", expiresIn: 900 } });
  const fromBrowser = await app.inject({ method: "GET", url: "/api/always-tokens", cookies: { session: "browser" } });
  assert.equal(fromBrowser.statusCode, 200);
  assert.deepEqual(fromBrowser.json(), { ok: true }, "a cookie request's answer never carries an app's tokens");
});

test("CORS answers an app origin's preflight and requests, and nobody else's", async (t) => {
  const app = await createApp(t);
  const preflight = await app.inject({
    method: "OPTIONS",
    url: "/api/notes",
    headers: { origin: IOS, "access-control-request-method": "POST", "access-control-request-headers": "authorization,x-jskit-client" }
  });
  assert.equal(preflight.statusCode, 204);
  assert.equal(preflight.headers["access-control-allow-origin"], IOS);
  assert.match(preflight.headers["access-control-allow-headers"], /authorization/iu);
  assert.match(preflight.headers["access-control-allow-headers"], /x-jskit-client/iu);
  assert.equal(preflight.headers["access-control-allow-credentials"], undefined, "no cookies cross to the app");
  const request = await app.inject({ method: "POST", url: "/api/notes", headers: appHeaders(IOS) });
  assert.equal(request.headers["access-control-allow-origin"], IOS);
  const other = await app.inject({ method: "OPTIONS", url: "/api/notes", headers: { origin: "https://evil.example", "access-control-request-method": "POST" } });
  assert.equal(other.headers["access-control-allow-origin"], undefined);
});
