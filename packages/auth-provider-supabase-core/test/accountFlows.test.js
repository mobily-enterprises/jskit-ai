import assert from "node:assert/strict";
import test from "node:test";
import { resolveSupabaseConfig } from "../src/server/lib/config.js";
import { createSupabaseAccountFlows } from "../src/server/lib/accountFlows.js";

// Signing in with a password and registering, against a stubbed Supabase client and a profile mirror that records
// what it synchronized.

const SUPABASE_USER = Object.freeze({
  id: "supabase-user-1",
  email: "ada@example.com",
  app_metadata: { provider: "email", providers: ["email"] },
  identities: [{ provider: "email" }]
});

function accountFlowsFixture({ auth = {}, settings = { passwordSignInEnabled: true, passwordSetupRequired: false } } = {}) {
  const synced = [];
  const flows = createSupabaseAccountFlows({
    config: resolveSupabaseConfig({
      config: { auth: { profileMode: "users" } },
      env: { APP_PUBLIC_URL: "http://localhost:5173", APP_ENV: "development" }
    }),
    clients: {
      ensureConfigured() {},
      createSupabaseClient: () => ({ auth })
    },
    sessions: {},
    profileMirror: {
      async syncProfileFromSupabaseUser(user, email) {
        synced.push({ user, email });
        return { id: "7", email };
      }
    },
    securityStatus: {
      async passwordSignInPolicyForUser() {
        return { ...settings };
      }
    }
  });
  return { flows, synced };
}

test("a correct password is refused as invalid credentials while the account's password sign-in is off", async () => {
  const { flows } = accountFlowsFixture({
    settings: { passwordSignInEnabled: false, passwordSetupRequired: true },
    auth: {
      async signInWithPassword() {
        return { data: { user: SUPABASE_USER, session: { access_token: "access" } }, error: null };
      }
    }
  });

  await assert.rejects(
    () => flows.login({ email: "ada@example.com", password: "correct password" }),
    (error) => {
      assert.equal(error.statusCode, 401);
      assert.equal(error.code, "auth.login.invalidCredentials");
      return true;
    }
  );
});

test("a correct password signs in while the account's password sign-in is on", async () => {
  const { flows } = accountFlowsFixture({
    auth: {
      async signInWithPassword() {
        return { data: { user: SUPABASE_USER, session: { access_token: "access" } }, error: null };
      }
    }
  });

  const result = await flows.login({ email: "ada@example.com", password: "correct password" });
  assert.equal(result.profile.id, "7");
  assert.equal(result.session.access_token, "access");
});

test("registering an email that already has an account mirrors no profile and asks for confirmation", async () => {
  // With email confirmation on, Supabase answers a sign-up for a registered email with a stand-in user that has a
  // random id and no identities, instead of an error.
  const { flows, synced } = accountFlowsFixture({
    auth: {
      async signUp() {
        return { data: { user: { id: "random-stand-in", email: "ada@example.com", identities: [] }, session: null }, error: null };
      }
    }
  });

  const result = await flows.register({ email: "ada@example.com", password: "a good password value" });

  assert.equal(result.requiresEmailConfirmation, true);
  assert.equal(result.email, "ada@example.com");
  assert.equal(result.session, null);
  assert.deepEqual(synced, [], "the stand-in user is not mirrored into an app profile");
});

test("registering a new email that waits for confirmation mirrors its profile", async () => {
  const { flows, synced } = accountFlowsFixture({
    auth: {
      async signUp() {
        return { data: { user: SUPABASE_USER, session: null }, error: null };
      }
    }
  });

  const result = await flows.register({ email: "ada@example.com", password: "a good password value" });

  assert.equal(result.requiresEmailConfirmation, true);
  assert.equal(synced.length, 1);
});
