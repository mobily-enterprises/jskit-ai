import assert from "node:assert/strict";
import test from "node:test";
import {
  buildOAuthLoginRedirectUrl,
  buildOtpLoginRedirectUrl
} from "../src/server/lib/authRedirectUrls.js";
import { createSupabaseAccountFlows } from "../src/server/lib/accountFlows.js";
import { resolveSupabaseConfig } from "../src/server/lib/config.js";
import { createSupabaseOAuthFlows } from "../src/server/lib/oauthFlows.js";

test("buildOAuthLoginRedirectUrl targets /auth/login callback route", () => {
  const redirectTo = buildOAuthLoginRedirectUrl({
    appPublicUrl: "http://localhost:5173",
    provider: "google",
    providerIds: ["google"],
    returnTo: "/app"
  });

  const url = new URL(redirectTo);
  assert.equal(url.origin, "http://localhost:5173");
  assert.equal(url.pathname, "/auth/login");
  assert.equal(url.searchParams.get("oauthProvider"), "google");
  assert.equal(url.searchParams.get("oauthIntent"), "login");
  assert.equal(url.searchParams.get("oauthReturnTo"), "/app");
});

test("buildOAuthLoginRedirectUrl preserves app base path", () => {
  const redirectTo = buildOAuthLoginRedirectUrl({
    appPublicUrl: "https://example.com/tenant",
    provider: "google",
    providerIds: ["google"],
    returnTo: "/app"
  });

  const url = new URL(redirectTo);
  assert.equal(url.origin, "https://example.com");
  assert.equal(url.pathname, "/tenant/auth/login");
});

test("buildOtpLoginRedirectUrl targets /auth/login", () => {
  const redirectTo = buildOtpLoginRedirectUrl({
    appPublicUrl: "http://localhost:5173",
    returnTo: "/app"
  });

  const url = new URL(redirectTo);
  assert.equal(url.origin, "http://localhost:5173");
  assert.equal(url.pathname, "/auth/login");
  assert.equal(url.searchParams.get("returnTo"), "/app");
});

test("buildOtpLoginRedirectUrl keeps an absolute returnTo on an allowed origin and drops any other", () => {
  const allowedOrigins = ["https://app.example.com"];
  const kept = new URL(
    buildOtpLoginRedirectUrl({
      appPublicUrl: "https://app.example.com",
      returnTo: "https://app.example.com/w/acme",
      allowedOrigins
    })
  );
  assert.equal(kept.searchParams.get("returnTo"), "https://app.example.com/w/acme");

  const dropped = new URL(
    buildOtpLoginRedirectUrl({
      appPublicUrl: "https://app.example.com",
      returnTo: "https://attacker.example/steal",
      allowedOrigins
    })
  );
  assert.equal(dropped.searchParams.has("returnTo"), false);
});

test("buildOAuthLoginRedirectUrl keeps an absolute returnTo on an allowed origin and drops any other", () => {
  const allowedOrigins = ["https://app.example.com"];
  const kept = new URL(
    buildOAuthLoginRedirectUrl({
      appPublicUrl: "https://app.example.com",
      provider: "google",
      providerIds: ["google"],
      returnTo: "https://app.example.com/w/acme",
      allowedOrigins
    })
  );
  assert.equal(kept.searchParams.get("oauthReturnTo"), "https://app.example.com/w/acme");

  const dropped = new URL(
    buildOAuthLoginRedirectUrl({
      appPublicUrl: "https://app.example.com",
      provider: "google",
      providerIds: ["google"],
      returnTo: "https://attacker.example/steal",
      allowedOrigins
    })
  );
  assert.equal(dropped.searchParams.get("oauthReturnTo"), "/");
});

// The flows hand the builders the app's allowed origins (APP_PUBLIC_URL's and each surface's), so a returnTo they
// accepted reaches the redirect Supabase is given.
function redirectFlowsFixture() {
  const requests = [];
  const auth = {
    async signInWithOtp(input) {
      requests.push(input.options.emailRedirectTo);
      return { data: {}, error: null };
    },
    async signInWithOAuth(input) {
      requests.push(input.options.redirectTo);
      return { data: { url: "https://example.supabase.co/auth/v1/authorize" }, error: null };
    },
    async linkIdentity(input) {
      requests.push(input.options.redirectTo);
      return { data: { url: "https://example.supabase.co/auth/v1/authorize" }, error: null };
    }
  };
  const dependencies = {
    config: resolveSupabaseConfig({
      config: {
        auth: { oauth: { providers: ["google"] } },
        surfaceDefinitions: { admin: { id: "admin", routeBase: "/", origin: "https://admin.example.com" } }
      },
      env: { APP_PUBLIC_URL: "https://app.example.com", APP_ENV: "development" }
    }),
    clients: { ensureConfigured() {}, createSupabaseClient: () => ({ auth }) },
    sessions: { async setSessionFromRequestCookies() {} },
    profileMirror: {},
    securityStatus: {}
  };
  return {
    accountFlows: createSupabaseAccountFlows(dependencies),
    oauthFlows: createSupabaseOAuthFlows(dependencies),
    requests
  };
}

test("the one-time code's email link keeps an absolute returnTo on an allowed origin", async () => {
  const { accountFlows, requests } = redirectFlowsFixture();
  await accountFlows.requestOtpLogin({ email: "ada@example.com", returnTo: "https://admin.example.com/w/acme" });
  await accountFlows.requestOtpLogin({ email: "ada@example.com", returnTo: "https://attacker.example/steal" });

  assert.equal(new URL(requests[0]).searchParams.get("returnTo"), "https://admin.example.com/w/acme");
  assert.equal(new URL(requests[1]).searchParams.has("returnTo"), false);
});

test("the OAuth sign-in and link redirects keep an absolute returnTo on an allowed origin", async () => {
  const { oauthFlows, requests } = redirectFlowsFixture();
  await oauthFlows.oauthStart({ provider: "google", returnTo: "https://admin.example.com/w/acme" });
  await oauthFlows.startProviderLink({}, { provider: "google", returnTo: "https://admin.example.com/w/acme" });
  await oauthFlows.oauthStart({ provider: "google", returnTo: "https://attacker.example/steal" });

  assert.deepEqual(requests.map((redirectTo) => new URL(redirectTo).searchParams.get("oauthReturnTo")), [
    "https://admin.example.com/w/acme",
    "https://admin.example.com/w/acme",
    "/"
  ]);
});
