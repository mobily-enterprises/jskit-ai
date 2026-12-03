import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { registerAppleRoutes } from "../src/server/routes/appleRoutes.js";
import { AuthController } from "../src/server/controllers/AuthController.js";
import { AuthWebService } from "../src/server/services/AuthWebService.js";

test("Apple's form_post goes on to the login page with its code, state and first-sign-in name", async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  await registerAppleRoutes(app, { service: {} });
  const response = await app.inject({
    method: "POST",
    url: "/api/oauth/apple/callback",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({ code: "c1", state: "s1", user: '{"name":{"firstName":"Ada"}}', other: "dropped" }).toString()
  });
  assert.equal(response.statusCode, 303);
  const onward = new URL(response.headers.location, "https://app.example.com");
  assert.equal(onward.pathname, "/auth/login");
  assert.deepEqual(Object.fromEntries(onward.searchParams), { code: "c1", state: "s1", user: '{"name":{"firstName":"Ada"}}' });
});

test("Apple's notification is handed to the auth service with its signed payload", async (t) => {
  const payloads = [];
  const app = Fastify();
  t.after(() => app.close());
  await registerAppleRoutes(app, { service: { async appleNotification(payload) { payloads.push(payload); return { ok: true }; } } });
  const response = await app.inject({ method: "POST", url: "/api/oauth/apple/notifications", payload: { payload: "signed.jwt.here" } });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(payloads, ["signed.jwt.here"]);
});

test("native sign-in answers the person and puts the app's tokens through the session writer", async () => {
  const written = [];
  const authService = {
    async nativeSignInNonce() {
      return { nonce: "n1" };
    },
    async nativeSignIn(input, request) {
      assert.equal(request.authCredentials, "app");
      return { provider: input.provider, session: { access_token: "a" }, actor: { displayName: "Ada", email: "ada@example.com" } };
    },
    writeSessionCookies(_reply, session) {
      written.push(session);
    }
  };
  const controller = new AuthController({ service: new AuthWebService({ authService, devAuthBootstrapEnabled: false }) });
  const reply = { payload: null, code() { return this; }, send(value) { this.payload = value; } };
  await controller.nativeSignInNonce({}, reply);
  assert.deepEqual(reply.payload, { nonce: "n1" });
  await controller.nativeSignIn({ authCredentials: "app", body: { provider: "apple", idToken: "t", nonce: "n1" } }, reply);
  assert.deepEqual(reply.payload, { ok: true, provider: "apple", username: "Ada", email: "ada@example.com" });
  assert.deepEqual(written, [{ access_token: "a" }]);
  await assert.rejects(new AuthWebService({ authService: {}, devAuthBootstrapEnabled: false }).nativeSignIn({}, {}), /nativeSignIn/u);
});
