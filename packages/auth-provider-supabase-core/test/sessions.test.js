import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import * as jose from "jose";
import { resolveSupabaseConfig } from "../src/server/lib/config.js";
import { createSupabaseSessions } from "../src/server/lib/sessions.js";

// A request's Supabase session against a stubbed Supabase client, with the access token's signing keys served by a
// local JWKS server: a transient failure keeps the session for the next try, and signing out the account's other
// sessions asks Supabase for scope "others".

const TRANSIENT_ANSWER = Object.freeze({
  authenticated: false,
  clearSession: false,
  session: null,
  transientFailure: true
});

async function startJwksServer(t, respond) {
  const server = createServer((_request, response) => respond(response));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

async function signedAccessToken(supabaseUrl) {
  const { privateKey } = await jose.generateKeyPair("ES256");
  return new jose.SignJWT({ email: "ada@example.com" })
    .setProtectedHeader({ alg: "ES256", kid: "test-key" })
    .setIssuer(`${supabaseUrl}/auth/v1`)
    .setAudience("authenticated")
    .setSubject("supabase-user-1")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
}

function sessionsFixture({ supabaseUrl = "http://127.0.0.1:9", auth = {} } = {}) {
  const syncs = [];
  const sessions = createSupabaseSessions({
    config: resolveSupabaseConfig({
      config: {},
      env: {
        APP_PUBLIC_URL: "http://localhost:5173",
        APP_ENV: "development",
        AUTH_SUPABASE_URL: supabaseUrl,
        AUTH_SUPABASE_PUBLISHABLE_KEY: "publishable-key"
      }
    }),
    clients: { ensureConfigured() {}, createSupabaseClient: () => ({ auth }) },
    profileMirror: {
      async syncProfileFromSupabaseUser(user) {
        syncs.push(user);
        return { id: user.id, email: user.email };
      },
      async syncProfileFromJwtClaims(claims) {
        syncs.push(claims);
        return { id: claims.sub, email: claims.email };
      },
      withActor: (result) => result
    },
    profiles: {}
  });
  return { sessions, syncs };
}

test("an access token whose signing keys cannot be fetched for now is a transient failure that keeps the session", async (t) => {
  const supabaseUrl = await startJwksServer(t, (response) => {
    response.statusCode = 503;
    response.end("unavailable");
  });
  const getUserCalls = [];
  const { sessions, syncs } = sessionsFixture({
    supabaseUrl,
    auth: {
      async getUser(token) {
        getUserCalls.push(token);
        return { data: { user: null }, error: { status: 401, message: "invalid" } };
      }
    }
  });
  const accessToken = await signedAccessToken(supabaseUrl);

  const result = await sessions.authenticateRequest({ cookies: { sb_access_token: accessToken, sb_refresh_token: "refresh" } });

  assert.deepEqual(result, TRANSIENT_ANSWER);
  assert.deepEqual(getUserCalls, [], "a transient key fetch is not treated as an invalid token");
  assert.deepEqual(syncs, []);
});

test("an unverifiable access token whose Supabase check fails for now is a transient failure that keeps the session", async (t) => {
  const { publicKey } = await jose.generateKeyPair("ES256");
  const otherKey = { ...(await jose.exportJWK(publicKey)), kid: "other-key", alg: "ES256" };
  const supabaseUrl = await startJwksServer(t, (response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ keys: [otherKey] }));
  });
  const refreshCalls = [];
  const answers = [
    async () => ({ data: { user: null }, error: { status: 503, message: "Service unavailable" } }),
    async () => {
      throw new Error("fetch failed");
    }
  ];
  let answer = answers[0];
  const { sessions, syncs } = sessionsFixture({
    supabaseUrl,
    auth: {
      getUser: () => answer(),
      async refreshSession(input) {
        refreshCalls.push(input);
        return { data: {}, error: { status: 400, message: "Invalid Refresh Token" } };
      }
    }
  });
  const accessToken = await signedAccessToken(supabaseUrl);

  for (const next of answers) {
    answer = next;
    const result = await sessions.authenticateRequest({ cookies: { sb_access_token: accessToken, sb_refresh_token: "refresh" } });
    assert.deepEqual(result, TRANSIENT_ANSWER);
  }
  assert.deepEqual(refreshCalls, [], "the single-use refresh token is not spent on a transient failure");
  assert.deepEqual(syncs, []);
});

test("a refresh that fails for now is a transient failure that keeps the session", async () => {
  const answers = [
    async () => ({ data: { session: null, user: null }, error: { status: 502, message: "Bad gateway" } }),
    async () => {
      throw new Error("network timeout");
    }
  ];
  let answer = answers[0];
  const refreshCalls = [];
  const { sessions, syncs } = sessionsFixture({
    auth: {
      async refreshSession(input) {
        refreshCalls.push(input);
        return answer();
      }
    }
  });

  for (const next of answers) {
    answer = next;
    assert.deepEqual(await sessions.authenticateRequest({ cookies: { sb_refresh_token: "refresh" } }), TRANSIENT_ANSWER);
  }
  assert.deepEqual(refreshCalls, [{ refresh_token: "refresh" }, { refresh_token: "refresh" }]);
  assert.deepEqual(syncs, []);
});

test("signing out the account's other sessions asks Supabase for scope others, and maps its refusal", async () => {
  const signOuts = [];
  const sessionsSet = [];
  let signOutAnswer = { error: null };
  const { sessions } = sessionsFixture({
    auth: {
      async setSession(input) {
        sessionsSet.push(input);
        return {
          data: { session: { access_token: "access" }, user: { id: "supabase-user-1", email: "ada@example.com" } },
          error: null
        };
      },
      async signOut(input) {
        signOuts.push(input);
        return signOutAnswer;
      }
    }
  });
  const request = { cookies: { sb_access_token: "access", sb_refresh_token: "refresh" } };

  assert.deepEqual(await sessions.signOutOtherSessions(request), { ok: true });
  assert.deepEqual(sessionsSet, [{ access_token: "access", refresh_token: "refresh" }]);
  assert.deepEqual(signOuts, [{ scope: "others" }]);

  signOutAnswer = { error: { status: 429, message: "Too many requests" } };
  await assert.rejects(
    () => sessions.signOutOtherSessions(request),
    (error) => {
      assert.equal(error.statusCode, 429);
      assert.equal(error.code, "auth.supabase.login.rateLimited");
      return true;
    }
  );
});
