import assert from "node:assert/strict";
import test from "node:test";
import { buildOAuthMethodId } from "@jskit-ai/auth-core/shared/authMethods";
import { resolveSupabaseConfig } from "../src/server/lib/config.js";
import { createSupabaseOAuthFlows } from "../src/server/lib/oauthFlows.js";
import {
  buildAuthMethodsStatusFromSupabaseUser,
  buildSecurityStatusFromAuthMethodsStatus
} from "../src/server/lib/authMethodStatus.js";

// Completing an OAuth sign-in and unlinking a provider, against a stubbed Supabase client, with the account's
// sign-in methods worked out from its Supabase user by the real method status code.

const CONFIG = resolveSupabaseConfig({
  config: { auth: { profileMode: "users", oauth: { providers: ["google"] } } },
  env: { APP_PUBLIC_URL: "http://localhost:5173", APP_ENV: "development" }
});
const GOOGLE_METHOD_ID = buildOAuthMethodId("google");
const GOOGLE_IDENTITY = Object.freeze({ provider: "google", identity_id: "google-identity-1" });
const EMAIL_IDENTITY = Object.freeze({ provider: "email", identity_id: "email-identity-1" });

function supabaseUser({ providers, identities }) {
  return { id: "supabase-user-1", email: "ada@example.com", app_metadata: { providers }, identities };
}

function oauthFlowsFixture({ auth = {}, users = [] } = {}) {
  const synced = [];
  const remainingUsers = [...users];
  const flows = createSupabaseOAuthFlows({
    config: CONFIG,
    clients: { ensureConfigured() {}, createSupabaseClient: () => ({ auth }) },
    sessions: { async setSessionFromRequestCookies() {} },
    profileMirror: {
      async syncProfileFromSupabaseUser(user, email) {
        synced.push({ user, email });
        return { id: "7", email };
      }
    },
    securityStatus: {
      async currentAuthContext() {
        const user = remainingUsers.shift();
        return {
          user,
          authMethodsStatus: buildAuthMethodsStatusFromSupabaseUser(user, { oauthProviders: CONFIG.oauth.providers })
        };
      },
      buildSecurityStatus: (authMethodsStatus) => buildSecurityStatusFromAuthMethodsStatus(authMethodsStatus)
    }
  });
  return { flows, synced };
}

function assertFieldCodes(error, expected) {
  assert.equal(error.statusCode, 400);
  assert.deepEqual(
    Object.fromEntries(Object.entries(error.details.fieldErrorCodes).map(([field, entry]) => [field, entry.code])),
    expected
  );
  return true;
}

function sessionAnswer() {
  return {
    data: { user: { id: "supabase-user-1", email: "ada@example.com" }, session: { access_token: "access" } },
    error: null
  };
}

test("oauthComplete refuses half a token pair, and a callback with neither a code nor a token pair", async () => {
  const calls = [];
  const { flows } = oauthFlowsFixture({
    auth: {
      async setSession(input) {
        calls.push(input);
        return sessionAnswer();
      },
      async exchangeCodeForSession(code) {
        calls.push(code);
        return sessionAnswer();
      }
    }
  });

  await assert.rejects(
    () => flows.oauthComplete({ provider: "google", accessToken: "access" }),
    (error) => assertFieldCodes(error, { refreshToken: "auth.supabase.tokens.refreshTokenRequired", code: "auth.supabase.oauth.codeRequired" })
  );
  await assert.rejects(
    () => flows.oauthComplete({ provider: "google", code: "oauth-code", refreshToken: "refresh" }),
    (error) => assertFieldCodes(error, { accessToken: "auth.supabase.tokens.accessTokenRequired" })
  );
  await assert.rejects(
    () => flows.oauthComplete({ provider: "google" }),
    (error) => assertFieldCodes(error, { code: "auth.supabase.oauth.codeRequired" })
  );
  assert.deepEqual(calls, [], "Supabase is never asked to complete a refused callback");
});

test("oauthComplete maps a cancelled sign-in to auth.supabase.oauth.cancelled and any other callback error to failed", async () => {
  const { flows, synced } = oauthFlowsFixture();

  await assert.rejects(
    () => flows.oauthComplete({ provider: "google", error: "access_denied" }),
    (error) => {
      assert.equal(error.statusCode, 401);
      assert.equal(error.code, "auth.supabase.oauth.cancelled");
      return true;
    }
  );
  await assert.rejects(
    () => flows.oauthComplete({ provider: "google", error_code: "server_error" }),
    (error) => {
      assert.equal(error.statusCode, 401);
      assert.equal(error.code, "auth.supabase.oauth.failed");
      return true;
    }
  );
  assert.deepEqual(synced, []);
});

test("oauthComplete exchanges a code, or sets a token pair, and signs in", async () => {
  const calls = [];
  const { flows, synced } = oauthFlowsFixture({
    auth: {
      async setSession(input) {
        calls.push({ setSession: input });
        return sessionAnswer();
      },
      async exchangeCodeForSession(code) {
        calls.push({ exchangeCodeForSession: code });
        return sessionAnswer();
      }
    }
  });

  const byCode = await flows.oauthComplete({ provider: "google", code: "oauth-code" });
  const byPair = await flows.oauthComplete({ accessToken: "access", refreshToken: "refresh" });

  assert.deepEqual(calls, [
    { exchangeCodeForSession: "oauth-code" },
    { setSession: { access_token: "access", refresh_token: "refresh" } }
  ]);
  assert.equal(byCode.provider, "google");
  assert.equal(byCode.session.access_token, "access");
  assert.equal(byPair.provider, null, "a bare token pair names no provider");
  assert.equal(byPair.profile.id, "7");
  assert.equal(synced.length, 2);
});

test("oauthComplete refuses a code Supabase rejects as an invalid link", async () => {
  const { flows, synced } = oauthFlowsFixture({
    auth: {
      async exchangeCodeForSession() {
        return { data: { user: null, session: null }, error: { status: 400, message: "invalid flow state" } };
      }
    }
  });

  await assert.rejects(
    () => flows.oauthComplete({ provider: "google", code: "used-code" }),
    (error) => {
      assert.equal(error.statusCode, 401);
      assert.equal(error.code, "auth.supabase.recovery.linkInvalid");
      return true;
    }
  );
  assert.deepEqual(synced, []);
});

test("unlinkProvider refuses a provider that is not linked to the account", async () => {
  const unlinked = [];
  const { flows } = oauthFlowsFixture({
    auth: { async unlinkIdentity(identity) { unlinked.push(identity); return { data: {}, error: null }; } },
    users: [supabaseUser({ providers: ["email"], identities: [EMAIL_IDENTITY] })]
  });

  await assert.rejects(
    () => flows.unlinkProvider({}, { provider: "google" }),
    (error) => assertFieldCodes(error, { provider: "auth.supabase.unlink.notLinked" })
  );
  assert.deepEqual(unlinked, []);
});

test("unlinkProvider refuses to unlink the account's only sign-in identity", async () => {
  const unlinked = [];
  const { flows } = oauthFlowsFixture({
    auth: { async unlinkIdentity(identity) { unlinked.push(identity); return { data: {}, error: null }; } },
    users: [supabaseUser({ providers: ["google"], identities: [GOOGLE_IDENTITY] })]
  });

  await assert.rejects(
    () => flows.unlinkProvider({}, { provider: "google" }),
    (error) => {
      assert.equal(error.statusCode, 409);
      assert.equal(error.code, "auth.supabase.methods.lastEnabled");
      return true;
    }
  );
  assert.deepEqual(unlinked, []);
});

test("unlinkProvider refuses a linked provider whose identity Supabase does not list", async () => {
  const unlinked = [];
  const { flows } = oauthFlowsFixture({
    auth: { async unlinkIdentity(identity) { unlinked.push(identity); return { data: {}, error: null }; } },
    users: [supabaseUser({ providers: ["email", "google"], identities: [EMAIL_IDENTITY] })]
  });

  await assert.rejects(
    () => flows.unlinkProvider({}, { provider: "google" }),
    (error) => {
      assert.equal(error.statusCode, 409);
      assert.equal(error.code, "auth.supabase.unlink.identityUnresolved");
      return true;
    }
  );
  assert.deepEqual(unlinked, []);
});

test("unlinkProvider unlinks the provider's identity and answers the account's refreshed security status", async () => {
  const unlinked = [];
  const { flows } = oauthFlowsFixture({
    auth: { async unlinkIdentity(identity) { unlinked.push(identity); return { data: {}, error: null }; } },
    users: [
      supabaseUser({ providers: ["email", "google"], identities: [EMAIL_IDENTITY, GOOGLE_IDENTITY] }),
      supabaseUser({ providers: ["email"], identities: [EMAIL_IDENTITY] })
    ]
  });

  const result = await flows.unlinkProvider({}, { provider: "google" });

  assert.deepEqual(unlinked, [GOOGLE_IDENTITY]);
  const google = result.securityStatus.authMethods.find((method) => method.id === GOOGLE_METHOD_ID);
  assert.equal(google.configured, false);
});
