import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createTransactionSealer } from "../src/server/lib/transactionCookie.js";
import { createOidcAuthService } from "../src/server/lib/service.js";
import { createOidcStore } from "../src/server/lib/store.js";
import { APP_ORIGIN, createRelyingParty, requestAt } from "../test-support/harness.js";

// The service's own refusals and fallbacks, which answer before or without the issuer: the issuer here is a double
// whose answers each test sets, and nothing reaches the network.

const ISSUER = Object.freeze({ issuer: "https://accounts.example.test", registrationToken: "test-registration-token" });
const DEV_SECRET = "preview-secret-0123456789abcdef";
const ADA = Object.freeze({ sub: "usr_test_ada", email: "ada@example.test", displayName: "Ada Lovelace" });

function refuseNetwork() {
  throw new Error("The test reached the network.");
}

/** A service over the harness's database and store, with `issuer` as its issuer client and a clock the test moves. */
async function serviceOver(t, { issuer = {}, env = {}, profiles } = {}) {
  const clock = { now: Date.parse("2026-12-01T10:00:00.000Z") };
  const now = () => clock.now;
  const rp = await createRelyingParty({ issuer: ISSUER, env, fetchImpl: refuseNetwork, now });
  t.after(() => rp.close());
  const warnings = [];
  const store = profiles ? createOidcStore({ database: { knex: rp.knex }, profiles, now }) : rp.store;
  const service = createOidcAuthService({
    config: rp.config,
    store,
    issuer,
    profileProjector: { findByIdentity: async () => ({ id: "1" }), syncIdentityProfile: async () => ({ id: "1" }) },
    logger: { info() {}, warn: (details, message) => warnings.push(message) },
    now
  });
  return { rp, service, clock, warnings };
}

/** Stores an app session as a sign-in would, and answers the cookie that carries it. */
async function storedSession(rp, { id = "oses_one", purpose = "normal", clientId = "app-client", idToken = "header.payload.sig" } = {}) {
  const token = `token-${id}`;
  await rp.store.createSession({
    id,
    tokenHash: createHash("sha256").update(token).digest("base64url"),
    issuer: ISSUER.issuer,
    clientId,
    sub: ADA.sub,
    email: ADA.email,
    displayName: ADA.displayName,
    idToken,
    purpose,
    expiresAt: new Date(Date.parse("2026-12-02T10:00:00.000Z")).toISOString()
  });
  return { jskit_oidc_session: token };
}

test("a sign-in from a request with no usable address is refused before the issuer is asked", async (t) => {
  const { service } = await serviceOver(t, { issuer: { configurationForOrigin: refuseNetwork } });
  for (const host of ["", "bad host:5173"]) {
    await assert.rejects(service.oauthStart({ provider: "oidc" }, { headers: { host }, protocol: "http", socket: {} }), {
      statusCode: 400,
      message: "This request has no usable address.",
      code: "auth.oidc.request.noAddress"
    }, JSON.stringify(host));
  }
});

test("a sign-in attempt is refused once its 10 minutes are up", async (t) => {
  const { rp, service, clock } = await serviceOver(t, { issuer: { configurationForOrigin: refuseNetwork } });
  const sealer = createTransactionSealer({ secret: rp.config.sessionSecret, now: () => clock.now });
  const attempt = sealer.seal({ state: "the-state", nonce: "n", verifier: "v", origin: APP_ORIGIN, returnTo: "/" });
  clock.now += 10 * 60 * 1000 - 1;
  assert.equal(sealer.open(attempt).state, "the-state", "still open a millisecond before");
  clock.now += 1;
  await assert.rejects(service.oauthComplete({ code: "code", state: "the-state" }, requestAt(APP_ORIGIN, { jskit_oidc_attempt: attempt })), {
    statusCode: 400,
    message: "This sign-in took too long or started in another browser. Start again.",
    code: "auth.oidc.signIn.expired"
  });
});

test("preview identity needs a user id or an email, and treats a failing profile lookup as no such user", async (t) => {
  const env = { AUTH_DEV_BYPASS_ENABLED: "true", AUTH_DEV_BYPASS_SECRET: DEV_SECRET };
  const preview = { ...requestAt(), headers: { host: "localhost:5173", "x-jskit-dev-auth-secret": DEV_SECRET } };
  const { service } = await serviceOver(t, { env });
  await assert.rejects(service.devLoginAs({ userId: "  ", email: "" }, preview), {
    status: 400,
    message: "Provide a user id or email.",
    code: "auth.dev.userRequired",
    details: {
      fieldErrors: { userId: "Provide a user id or email.", email: "Provide a user id or email." },
      fieldErrorCodes: {
        userId: { code: "auth.dev.userRequired", params: {} },
        email: { code: "auth.dev.userRequired", params: {} }
      }
    }
  });

  const failing = {
    findByIdentity: async () => { throw new Error("users table is unavailable"); },
    findByEmail: async () => { throw new Error("users table is unavailable"); }
  };
  const { service: unavailable, rp } = await serviceOver(t, { env, profiles: failing });
  await assert.rejects(unavailable.devLoginAs({ email: ADA.email }, preview), {
    code: "auth.dev.userNotFound",
    details: { fieldErrors: { email: "User not found." }, fieldErrorCodes: { email: { code: "auth.dev.userNotFound", params: {} } } }
  });
  assert.equal((await rp.knex("auth_oidc_sessions").count({ count: "*" }))[0].count, 0);
});

test("a preview identity session presented from another computer or address ends the session", async (t) => {
  const env = { AUTH_DEV_BYPASS_ENABLED: "true", AUTH_DEV_BYPASS_SECRET: DEV_SECRET };
  const { rp, service } = await serviceOver(t, { env });
  const cookies = await storedSession(rp, { purpose: "dev-auth" });
  const local = await service.authenticateRequest(requestAt(APP_ORIGIN, cookies));
  assert.equal(local.authenticated, true);
  assert.equal(local.sessionPurpose, "dev-auth");

  const remotePeer = { ...requestAt(APP_ORIGIN, cookies), socket: { remoteAddress: "203.0.113.5" } };
  const publicHost = requestAt("http://app.example.test", cookies);
  for (const request of [remotePeer, publicHost]) {
    assert.deepEqual(await service.authenticateRequest(request), {
      authenticated: false,
      clearSession: true,
      session: null,
      transientFailure: false
    });
  }
});

test("logging out everywhere falls back to the app's root when the issuer has no end-session address or cannot say", async (t) => {
  let answer = () => ({ serverMetadata: () => ({ issuer: ISSUER.issuer }) });
  const issuer = { configurationForClientId: async (clientId) => answer(clientId) };
  const { rp, service, warnings } = await serviceOver(t, { issuer });
  const revokedAt = async (id) => (await rp.knex("auth_oidc_sessions").where({ id }).first("revoked_at")).revoked_at;

  const noEndpoint = await storedSession(rp, { id: "oses_no_endpoint" });
  assert.equal(await service.logoutEverywhere(requestAt(APP_ORIGIN, noEndpoint), { everywhere: true }), "/");
  assert.notEqual(await revokedAt("oses_no_endpoint"), null);
  assert.deepEqual(warnings, []);

  answer = () => {
    throw new Error("discovery failed");
  };
  const unreachable = await storedSession(rp, { id: "oses_unreachable" });
  assert.equal(await service.logoutEverywhere(requestAt(APP_ORIGIN, unreachable), { everywhere: true }), "/");
  assert.notEqual(await revokedAt("oses_unreachable"), null);
  assert.deepEqual(warnings, ["OIDC end-session address is unavailable."]);
  assert.equal((await service.authenticateRequest(requestAt(APP_ORIGIN, unreachable))).authenticated, false);
});
