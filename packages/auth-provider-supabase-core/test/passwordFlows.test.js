import assert from "node:assert/strict";
import test from "node:test";
import { resolveSupabaseConfig } from "../src/server/lib/config.js";
import { createSupabasePasswordFlows } from "../src/server/lib/passwordFlows.js";
import { buildAuthMethodsStatusFromSupabaseUser, buildSecurityStatusFromAuthMethodsStatus } from "../src/server/lib/authMethodStatus.js";

// Turning password sign-in on or off, resetting and changing a password, against stubbed Supabase clients and
// settings that record what they were asked.

function supabaseConfig(profileMode) {
  return resolveSupabaseConfig({
    config: { auth: { profileMode } },
    env: { APP_PUBLIC_URL: "http://localhost:5173", APP_ENV: "development" }
  });
}

// A Supabase user who has a password (the "email" provider).
const PASSWORD_USER = Object.freeze({
  id: "supabase-user-1",
  email: "ada@example.com",
  app_metadata: { provider: "email", providers: ["email"] },
  identities: [{ provider: "email" }]
});

// A Supabase user who signed up through Google and never set a password.
const OAUTH_ONLY_USER = Object.freeze({
  id: "supabase-user-1",
  email: "ada@example.com",
  app_metadata: { provider: "google", providers: ["google"] },
  identities: [{ provider: "google" }]
});

function passwordFlowsFixture({
  profileMode = "users",
  user = PASSWORD_USER,
  settings = { passwordSignInEnabled: true, passwordSetupRequired: false },
  updateUser = async () => ({ data: { user }, error: null }),
  verifySignIn = async () => ({ data: { user, session: { access_token: "verify-access" } }, error: null }),
  settingsWrite = async (_userId, enabled, options) => ({ passwordSignInEnabled: enabled, ...options })
} = {}) {
  const calls = { updateUser: [], signIn: [], signOut: [], settingsWrites: [], setupRequiredWrites: [] };
  const state = { settings: { ...settings } };
  function createSupabaseClient() {
    return {
      auth: {
        async updateUser(input) {
          calls.updateUser.push(input);
          return updateUser(input);
        },
        async signInWithPassword(input) {
          calls.signIn.push(input);
          return verifySignIn(input);
        },
        async signOut(input) {
          calls.signOut.push(input);
          return { error: null };
        }
      }
    };
  }
  const flows = createSupabasePasswordFlows({
    config: supabaseConfig(profileMode),
    clients: { ensureConfigured() {}, createSupabaseClient },
    sessions: {
      async setSessionFromRequestCookies() {
        return { data: { user, session: { access_token: "access" } } };
      },
      async setRecoverySessionFromRequestCookies() {
        return { data: { user, session: { access_token: "recovery-access" } } };
      }
    },
    profileMirror: {
      async syncProfileFromSupabaseUser() {
        return { id: "7", email: user.email };
      }
    },
    securityStatus: {
      async passwordSignInPolicyForUser() {
        return { ...state.settings };
      },
      async currentAuthContext() {
        return {
          user,
          profile: { id: "7", email: user.email },
          ...state.settings,
          authMethodsStatus: buildAuthMethodsStatusFromSupabaseUser(user, { ...state.settings, oauthProviders: [] })
        };
      },
      buildSecurityStatus: (status) => buildSecurityStatusFromAuthMethodsStatus(status, { actions: {} })
    },
    profiles: {
      userSettingsRepository: {
        async updatePasswordSignInEnabled(userId, enabled, options = {}) {
          calls.settingsWrites.push({ userId, enabled, options });
          const next = await settingsWrite(userId, enabled, options);
          state.settings = { ...state.settings, ...next };
          return state.settings;
        },
        async updatePasswordSetupRequired(userId, required) {
          calls.setupRequiredWrites.push({ userId, required });
        }
      }
    }
  });
  return { flows, calls, state };
}

const passwordMethod = (result) => result.securityStatus.authMethods.find((method) => method.id === "password");

test("turning password sign-in off rotates the Supabase password and records the setting", async () => {
  const { flows, calls, state } = passwordFlowsFixture();

  const result = await flows.setPasswordSignInEnabled({}, { enabled: false });

  assert.equal(calls.updateUser.length, 1);
  assert.equal(typeof calls.updateUser[0].password, "string");
  assert.ok(calls.updateUser[0].password.length >= 32, "the password becomes an unknown high-entropy secret");
  assert.deepEqual(state.settings, { passwordSignInEnabled: false, passwordSetupRequired: true });
  assert.equal(passwordMethod(result).enabled, false);
});

test("turning password sign-in off is refused, with the setting left on, when Supabase does not replace the password", async () => {
  const failures = [
    ["throws", async () => { throw new Error("reauthentication_needed"); }],
    ["answers an error", async () => ({ data: { user: null }, error: { status: 400, message: "reauthentication needed" } })]
  ];
  for (const [label, updateUser] of failures) {
    const { flows, calls, state } = passwordFlowsFixture({ updateUser });

    await assert.rejects(
      () => flows.setPasswordSignInEnabled({}, { enabled: false }),
      (error) => {
        assert.equal(error.statusCode, 409, label);
        assert.equal(error.code, "auth.supabase.methods.reauthenticationRequired", label);
        return true;
      }
    );
    assert.equal(calls.updateUser.length, 1, label);
    assert.deepEqual(state.settings, { passwordSignInEnabled: true, passwordSetupRequired: false },
      `${label}: password sign-in stays on, since the old password still works at Supabase`);
  }
});

test("a settings write that fails leaves the Supabase password unchanged", async () => {
  const { flows, calls } = passwordFlowsFixture({
    settingsWrite: async () => {
      throw new Error("database unavailable");
    }
  });

  await assert.rejects(() => flows.setPasswordSignInEnabled({}, { enabled: false }), /database unavailable/);
  assert.equal(calls.updateUser.length, 0, "the password is not rotated before the setting that disables it is stored");
});

test("profile mode provider refuses the password toggle before touching the Supabase password", async () => {
  const { flows, calls } = passwordFlowsFixture({ profileMode: "provider" });

  await assert.rejects(
    () => flows.setPasswordSignInEnabled({}, { enabled: false }),
    (error) => {
      assert.equal(error.code, "AUTH_OPERATION_UNSUPPORTED");
      assert.equal(error.details.operation, "setPasswordSignInEnabled");
      return true;
    }
  );
  assert.equal(calls.updateUser.length, 0);
  assert.equal(calls.settingsWrites.length, 0);
});

test("turning off the last enabled sign-in method is refused with 409", async () => {
  // Email one-time codes always stay enabled, so with the password already off, only one method is left on.
  const { flows, calls } = passwordFlowsFixture({ settings: { passwordSignInEnabled: false, passwordSetupRequired: true } });

  await assert.rejects(
    () => flows.setPasswordSignInEnabled({}, { enabled: false }),
    (error) => {
      assert.equal(error.statusCode, 409);
      assert.equal(error.code, "auth.supabase.methods.lastEnabled");
      return true;
    }
  );
  assert.equal(calls.updateUser.length, 0);
  assert.equal(calls.settingsWrites.length, 0);
});

test("turning password sign-in on without a password is refused with 400", async () => {
  const { flows, calls } = passwordFlowsFixture({ user: OAUTH_ONLY_USER });

  await assert.rejects(
    () => flows.setPasswordSignInEnabled({}, { enabled: true }),
    (error) => {
      assert.equal(error.statusCode, 400);
      assert.equal(error.details.fieldErrorCodes.enabled.code, "auth.supabase.methods.passwordNotSet");
      return true;
    }
  );
  assert.equal(calls.settingsWrites.length, 0);
});

test("turning password sign-in back on records it without touching the Supabase password", async () => {
  const { flows, calls, state } = passwordFlowsFixture({ settings: { passwordSignInEnabled: false, passwordSetupRequired: true } });

  const result = await flows.setPasswordSignInEnabled({}, { enabled: true });

  assert.equal(calls.updateUser.length, 0);
  assert.equal(state.settings.passwordSignInEnabled, true);
  assert.equal(state.settings.passwordSetupRequired, true, "a password still has to be set after a rotation");
  assert.equal(passwordMethod(result).enabled, true);
});

test("resetting the password of an account whose password sign-in is off is refused with 409", async () => {
  const { flows, calls } = passwordFlowsFixture({ settings: { passwordSignInEnabled: false, passwordSetupRequired: true } });

  await assert.rejects(
    () => flows.resetPassword({ password: "new password value" }, {}),
    (error) => {
      assert.equal(error.statusCode, 409);
      assert.equal(error.code, "auth.supabase.password.signInDisabled");
      return true;
    }
  );
  assert.equal(calls.updateUser.length, 0);
});

test("changing the password signs out the session that verified the current password", async () => {
  const { flows, calls } = passwordFlowsFixture();

  await flows.changePassword({}, { currentPassword: "old password value", newPassword: "new password value" });

  assert.deepEqual(calls.signIn, [{ email: "ada@example.com", password: "old password value" }]);
  assert.deepEqual(calls.signOut, [{ scope: "local" }],
    "the verification sign-in's session is ended, so no session nobody holds is left on the account");
  assert.deepEqual(calls.updateUser, [{ password: "new password value" }]);
});

test("changing the password always checks the current password", async () => {
  const { flows, calls } = passwordFlowsFixture({
    verifySignIn: async () => ({ data: { user: null, session: null }, error: { status: 400, message: "Invalid login credentials" } })
  });

  await assert.rejects(
    () => flows.changePassword({}, { currentPassword: "wrong", newPassword: "new password value", requireCurrentPassword: false })
  );
  assert.equal(calls.signIn.length, 1, "requireCurrentPassword is not an option");
  assert.equal(calls.updateUser.length, 0);
});
