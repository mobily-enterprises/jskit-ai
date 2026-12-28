import assert from "node:assert/strict";
import test from "node:test";
import { createUsersBootstrapContributor } from "../src/server/usersBootstrapContributor.js";
import { resolveAvatarPolicy } from "../src/shared/avatarPolicy.js";

function createAuthenticatedProfile(overrides = {}) {
  return {
    id: "7",
    authProvider: "local",
    authProviderUserSid: "user-7",
    username: "tester",
    displayName: "Test User",
    email: "test@example.com",
    ...overrides
  };
}

function createUserSettings() {
  return {
    theme: "system",
    locale: "en",
    timeZone: "UTC",
    dateFormat: "YYYY-MM-DD",
    numberFormat: "1,234.56",
    currencyCode: "USD",
    avatarSize: 64,
    productUpdates: true,
    accountActivity: true,
    securityAlerts: true
  };
}

test("users bootstrap contributor exposes the generic authenticated bootstrap payload", async () => {
  const profile = createAuthenticatedProfile({ id: "12" });
  const writtenSessions = [];
  const contributor = createUsersBootstrapContributor({
    avatars: resolveAvatarPolicy({}),
    userProfilesRepository: {
      async findById() {
        return profile;
      }
    },
    userSettingsRepository: {
      async ensureForUserId() {
        return createUserSettings();
      }
    },
    authService: {
      writeSessionCookies(reply, session) {
        writtenSessions.push({ reply, session });
      },
      getOAuthProviderCatalog() {
        return {
          providers: [
            { id: "google", label: "Google" }
          ],
          defaultProvider: "google"
        };
      }
    }
  });

  const reply = {};
  const payload = await contributor.contribute({
    request: {
      async executeAction() {
        return {
          authenticated: true,
          actor: {
            id: profile.id,
            displayName: profile.displayName,
            email: profile.email
          },
          session: {
            csrfToken: "csrf-1"
          }
        };
      }
    },
    payload: {
      surfaceAccess: {
        consoleowner: true
      }
    },
    reply
  });
  assert.equal(writtenSessions.length, 1);
  assert.equal(writtenSessions[0].reply, reply);
  assert.deepEqual(writtenSessions[0].session, {
    csrfToken: "csrf-1"
  });
  assert.equal(payload.session.authenticated, true);
  assert.equal(payload.session.userId, "12");
  assert.deepEqual(payload.surfaceAccess, {
    consoleowner: true
  });
  assert.deepEqual(payload.app, {});
  assert.deepEqual(payload.session.oauthProviders, [
    {
      id: "google",
      label: "Google"
    }
  ]);
  assert.equal(payload.session.oauthDefaultProvider, "google");
  assert.deepEqual(payload.userSettings, createUserSettings());
  assert.equal(payload.requestMeta.hasRequest, true);
});

test("users bootstrap contributor emits anonymous bootstrap payload without workspace fields", async () => {
  const contributor = createUsersBootstrapContributor({
    avatars: resolveAvatarPolicy({}),
    userProfilesRepository: {
      async findById() {
        return null;
      }
    },
    userSettingsRepository: {
      async ensureForUserId() {
        return createUserSettings();
      }
    },
    authService: {
      getOAuthProviderCatalog() {
        return {
          providers: [],
          defaultProvider: null
        };
      }
    }
  });

  const payload = await contributor.contribute({
    request: {
      async executeAction() {
        return {
          authenticated: false
        };
      }
    },
    payload: {
      surfaceAccess: {
        consoleowner: false
      }
    },
    reply: {}
  });

  assert.deepEqual(payload.session, {
    authenticated: false,
    oauthProviders: [],
    oauthDefaultProvider: null
  });
  assert.deepEqual(payload.surfaceAccess, {
    consoleowner: false
  });
  assert.equal(payload.userSettings, null);
});

function contributorWithCookies(cookieCalls) {
  return createUsersBootstrapContributor({
    avatars: resolveAvatarPolicy({}),
    userProfilesRepository: { async findById() { return null; } },
    userSettingsRepository: { async ensureForUserId() { return createUserSettings(); } },
    authService: {
      clearSessionCookies(reply) { cookieCalls.push(["clear", reply]); },
      writeSessionCookies(reply) { cookieCalls.push(["write", reply]); }
    }
  });
}

test("a session the auth provider ends clears its cookies and bootstraps anonymously", async () => {
  const cookieCalls = [];
  const reply = {};
  const payload = await contributorWithCookies(cookieCalls).contribute({
    request: { async executeAction() { return { authenticated: false, clearSession: true }; } },
    payload: {},
    reply
  });
  assert.deepEqual(cookieCalls, [["clear", reply]]);
  assert.deepEqual(payload.session, { authenticated: false, oauthProviders: [], oauthDefaultProvider: null });
  assert.equal(payload.profile, null);
});

test("an auth provider that cannot answer for now refuses the bootstrap with 503 users.bootstrap.authUnavailable", async () => {
  const cookieCalls = [];
  await assert.rejects(
    contributorWithCookies(cookieCalls).contribute({
      request: { async executeAction() { return { authenticated: false, transientFailure: true }; } },
      payload: {},
      reply: {}
    }),
    (error) => {
      assert.equal(error.statusCode, 503);
      assert.equal(error.code, "users.bootstrap.authUnavailable");
      assert.equal(error.message, "Authentication service temporarily unavailable. Please retry.");
      return true;
    }
  );
  // The session is kept: only a provider that ends it clears its cookies.
  assert.deepEqual(cookieCalls, []);
});
