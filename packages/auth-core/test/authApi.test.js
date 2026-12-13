import assert from "node:assert/strict";
import test from "node:test";

import { createApi } from "../src/client/authApi.js";

test("authApi exposes the expected methods and request routes", async () => {
  const calls = [];
  const api = createApi({
    request: async (url, options = {}) => {
      calls.push({ url, options });
      return { ok: true };
    }
  });

  assert.deepEqual(Object.keys(api), [
    "session",
    "register",
    "resendRegisterConfirmation",
    "confirmRegistration",
    "registrationStatus",
    "inspectRegistrationConfirmation",
    "login",
    "requestOtp",
    "verifyOtp",
    "oauthStartUrl",
    "oauthComplete",
    "devLoginAs",
    "requestPasswordReset",
    "completePasswordRecovery",
    "resetPassword",
    "logout"
  ]);

  await api.session();
  await api.resendRegisterConfirmation({ email: "x@example.com" });
  await api.login({ email: "x@example.com" });
  await api.devLoginAs({ userId: "42" });
  await api.logout();
  await api.confirmRegistration({ token: "confirmation-code", password: "correct horse" });

  assert.equal(calls[0].url, "/api/session");
  assert.equal(calls[1].url, "/api/register/confirmation/resend");
  assert.equal(calls[1].options.method, "POST");
  assert.equal(calls[2].url, "/api/login");
  assert.equal(calls[2].options.method, "POST");
  assert.equal(calls[3].url, "/api/dev-auth/login-as");
  assert.equal(calls[3].options.method, "POST");
  assert.equal(calls[4].url, "/api/logout");
  assert.equal(calls[4].options.method, "POST");
  assert.equal(calls[5].url, "/api/register/confirm");
  assert.deepEqual(calls[5].options, { method: "POST", body: { token: "confirmation-code", password: "correct horse" } });

  await api.confirmRegistration({ email: "x@example.com", pendingRegistration: "handle", code: "482913" });
  await api.registrationStatus({ email: "x@example.com", pendingRegistration: "handle" });
  await api.inspectRegistrationConfirmation({ token: "confirmation-code" });
  assert.deepEqual(calls.slice(6), [
    { url: "/api/register/confirm", options: { method: "POST", body: { email: "x@example.com", pendingRegistration: "handle", code: "482913" } } },
    { url: "/api/register/confirmation/status", options: { method: "POST", body: { email: "x@example.com", pendingRegistration: "handle" } } },
    { url: "/api/register/confirmation/inspect", options: { method: "POST", body: { token: "confirmation-code" } } }
  ]);
});

test("authApi oauthStartUrl builds provider path with optional returnTo", () => {
  const api = createApi({
    request: async () => ({})
  });

  assert.equal(api.oauthStartUrl("GitHub"), "/api/oauth/github/start");
  assert.equal(api.oauthStartUrl("github", { returnTo: "/console" }), "/api/oauth/github/start?returnTo=%2Fconsole");
  assert.equal(api.oauthStartUrl("github", { returnTo: "/invite/tok", invitationToken: " inv-1 " }),
    "/api/oauth/github/start?returnTo=%2Finvite%2Ftok&invitationToken=inv-1");
  assert.equal(api.oauthStartUrl("github", { invitationToken: "inv-1" }), "/api/oauth/github/start?invitationToken=inv-1");
});
