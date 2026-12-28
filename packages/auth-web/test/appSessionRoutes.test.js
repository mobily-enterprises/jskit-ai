import assert from "node:assert/strict";
import test from "node:test";
import { AUTH_PATHS } from "@jskit-ai/auth-core/shared/authPaths";
import { AuthController } from "../src/server/controllers/AuthController.js";
import { buildRoutes } from "../src/server/routes/authRoutes.js";
import { AuthWebService } from "../src/server/services/AuthWebService.js";

function createReplyStub() {
  return {
    statusCode: null,
    payload: null,
    code(value) {
      this.statusCode = value;
      return this;
    },
    send(value) {
      this.payload = value;
      return this;
    }
  };
}

test("an app's refresh and sign-out are public routes that take its refresh token, refresh rate-limited", () => {
  const routes = buildRoutes(new AuthController({ service: {} }));
  const refresh = routes.find((route) => route.path === AUTH_PATHS.APP_SESSION_REFRESH);
  const revoke = routes.find((route) => route.path === AUTH_PATHS.APP_SESSION_REVOKE);
  for (const route of [refresh, revoke]) {
    assert.equal(route.method, "POST");
    assert.equal(route.auth, "public", "an expired access token must not stop its own refresh");
    assert.ok(route.body.schema, "the refresh token is validated");
  }
  assert.deepEqual(refresh.rateLimit, { max: 30, timeWindow: "1 minute" });
});

test("the controller answers an app's new tokens and its sign-out from the auth service", async () => {
  const calls = [];
  const authService = {
    async refreshAppSession(refreshToken, request) {
      calls.push(["refresh", refreshToken, request.ip]);
      return { accessToken: "a2", refreshToken: "r2", expiresIn: 900 };
    },
    async revokeAppSession(refreshToken) {
      calls.push(["revoke", refreshToken]);
      return { ok: true };
    }
  };
  const controller = new AuthController({ service: new AuthWebService({ authService, devAuthBootstrapEnabled: false }) });
  const refreshed = createReplyStub();
  await controller.refreshAppSession({ ip: "203.0.113.9", body: { refreshToken: "r1" } }, refreshed);
  const revoked = createReplyStub();
  await controller.revokeAppSession({ body: { refreshToken: "r2" } }, revoked);

  assert.deepEqual(refreshed.payload, { accessToken: "a2", refreshToken: "r2", expiresIn: 900 });
  assert.deepEqual(revoked.payload, { ok: true });
  assert.deepEqual(calls, [["refresh", "r1", "203.0.113.9"], ["revoke", "r2"]]);
});

test("a provider without an optional operation refuses it by name, as unsupported", async () => {
  const service = new AuthWebService({ authService: {}, devAuthBootstrapEnabled: false });
  const unsupported = (operation) => ({
    status: 501,
    code: "AUTH_OPERATION_UNSUPPORTED",
    message: `Auth operation "${operation}" is not supported by the active provider.`
  });
  await assert.rejects(service.refreshAppSession({}, "r1"), unsupported("refreshAppSession"));
  await assert.rejects(service.revokeAppSession("r1"), unsupported("revokeAppSession"));
  await assert.rejects(service.signInWithPass({ pass: "p1" }, {}), unsupported("signInWithPass"));
  await assert.rejects(service.appleNotification("signed-payload"), unsupported("appleNotification"));
  await assert.rejects(service.startFrameSession({}), unsupported("startFrameSession"));
});
