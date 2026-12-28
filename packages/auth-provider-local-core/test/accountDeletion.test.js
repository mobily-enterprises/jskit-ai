import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { createLocalAuthService, createLocalFileBackend } from "../src/server/lib/index.js";
import { sha256Base64url } from "../src/server/lib/tokens.js";
import { localServiceOptions } from "../test-support/localService.js";
import { sessionCookies } from "../test-support/oauthHarness.js";

const PASSWORD = "correct horse battery staple";
const keys = await generateKeyPair("RS256");
const keySet = createLocalJWKSet({ keys: [{ ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256" }] });
const signIdentity = (claims) => new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuedAt().setExpirationTime("5m").sign(keys.privateKey);
const appleKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" });
const APPLE_ENV = {
  AUTH_APPLE_CLIENT_ID: "com.example.web",
  AUTH_APPLE_TEAM_ID: "TEAM123",
  AUTH_APPLE_KEY_ID: "KEY123",
  AUTH_APPLE_PRIVATE_KEY: appleKey,
  AUTH_APPLE_APP_AUDIENCES: "com.example.app"
};

async function service(t, { appleFetch } = {}) {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-local-deletion-"));
  t.after(() => fs.rm(storeDir, { recursive: true, force: true }));
  const backend = createLocalFileBackend({ storeDir });
  const local = createLocalAuthService({
    ...localServiceOptions({ env: APPLE_ENV }),
    backend,
    identityKeySets: { apple: keySet, google: keySet },
    ...(appleFetch ? { appleFetch } : {})
  });
  return { local, backend };
}

const browser = (session) => ({ ip: "203.0.113.9", headers: {}, cookies: sessionCookies(session) });
const app = (accessToken) => ({ ip: "203.0.113.9", headers: { authorization: `Bearer ${accessToken}` }, cookies: {}, authCredentials: "app" });

test("a password account is deleted only with its password, after the application's own records, with its sessions", async (t) => {
  const { local, backend } = await service(t);
  const { session } = await local.register({ email: "ada@example.com", password: PASSWORD, displayName: "Ada" });
  // Everything else that belongs to the account: a linked identity, a second factor, an open recovery link and a
  // sign-in failure of its email.
  const userId = (await local.authenticateRequest(browser(session))).actor.providerUserId;
  await backend.withTransaction(async (tx) => {
    await tx.identities.create({ userId, provider: "google", providerSubject: "g-ada", email: "ada@example.com" });
    const now = new Date().toISOString();
    await tx.secondFactors.save({ userId, secretSealed: "sealed", confirmedAt: now, lastUsedStep: 0, recoveryCodes: [], failures: 0, lastFailedAt: "", lockedUntil: "", createdAt: now, updatedAt: now });
  });
  const { recoveryUrl } = await local.requestPasswordReset({ email: "ada@example.com" });
  const recoveryHash = sha256Base64url(new URL(recoveryUrl).searchParams.get("token"));
  await assert.rejects(local.login({ email: "ada@example.com", password: "not the password" }, null), { status: 401 });
  await backend.withRecords(async (tx) => {
    assert.equal((await tx.identities.listForUser(userId)).length, 1);
    assert.ok(await tx.secondFactors.find(userId));
    assert.ok(await tx.recovery.findByTokenHash(recoveryHash));
    assert.ok(await tx.signInFailures.find("ada@example.com"));
  });
  const before = [];
  const beforeDelete = async (account) => before.push(account);

  await assert.rejects(local.deleteAccount(browser(session), { password: "wrong" }, { beforeDelete }), {
    status: 400,
    code: "auth.local.account.passwordInvalid",
    // Named on the password field, so the person sees it beside the field they typed it in.
    details: { fieldErrors: { password: "That password isn't right." }, fieldErrorCodes: { password: { code: "auth.local.account.passwordInvalid", params: {} } } }
  });
  await assert.rejects(local.deleteAccount({ headers: {}, cookies: {} }, { password: PASSWORD }, { beforeDelete }), { status: 401 });
  assert.deepEqual(before, [], "a refused proof deletes nothing");
  assert.equal((await local.authenticateRequest(browser(session))).authenticated, true);

  assert.deepEqual(await local.deleteAccount(browser(session), { password: PASSWORD }, { beforeDelete }), { ok: true, session: null });
  assert.equal(before.length, 1);
  assert.equal(before[0].email, "ada@example.com");
  assert.equal((await local.authenticateRequest(browser(session))).authenticated, false, "its sessions are gone");
  await backend.withRecords(async (tx) => {
    assert.equal(await tx.users.findById(userId), null);
    assert.deepEqual(await tx.identities.listForUser(userId), [], "its identities are gone");
    assert.equal(await tx.secondFactors.find(userId), null, "its second factor is gone");
    assert.equal(await tx.recovery.findByTokenHash(recoveryHash), null, "its recovery links are gone");
    assert.equal(await tx.signInFailures.find("ada@example.com"), null, "its email's sign-in failures are gone");
  });
  await assert.rejects(local.login({ email: "ada@example.com", password: PASSWORD }, null), { status: 401 });
});

test("an Apple account needs a recent sign-in and a fresh Apple code, which revokes it at Apple before it goes", async (t) => {
  const calls = [];
  const appleFetch = async (url, init) => {
    const body = new URLSearchParams(init.body);
    calls.push([url.replace("https://appleid.apple.com", ""), body.get("client_id"), body.get("code") || body.get("token")]);
    if (url.endsWith("/auth/token")) {
      // The code came from the app's sheet, so it was issued to the app's bundle id, not the web's Services ID.
      return body.get("client_id") === "com.example.app"
        ? new Response(JSON.stringify({ refresh_token: "r-apple", access_token: "a-apple" }), { status: 200 })
        : new Response(JSON.stringify({ error: "invalid_client" }), { status: 400 });
    }
    return new Response("", { status: 200 });
  };
  const { local } = await service(t, { appleFetch });
  const { nonce } = await local.nativeSignInNonce();
  const idToken = await signIdentity({ iss: "https://appleid.apple.com", aud: "com.example.app", sub: "001.apple", email: "ada@privaterelay.appleid.com", email_verified: "true", nonce });
  const signInRequest = app("");
  delete signInRequest.headers.authorization;
  const signedIn = await local.nativeSignIn({ provider: "apple", idToken, nonce }, signInRequest);
  local.writeSessionCookies({ request: signInRequest, setCookie() {} }, signedIn.session);
  const request = () => app(signInRequest.appSession.accessToken);

  await assert.rejects(local.deleteAccount(request(), {}), { status: 409, code: "auth.local.account.appleReauthRequired" });
  assert.deepEqual(calls, []);
  await local.deleteAccount(request(), { appleAuthorizationCode: "code-1" });
  assert.deepEqual(calls, [
    ["/auth/token", "com.example.web", "code-1"],
    ["/auth/token", "com.example.app", "code-1"],
    ["/auth/revoke", "com.example.app", "r-apple"]
  ]);
  assert.equal((await local.authenticateRequest(request())).authenticated, false);
});

/** Signs an Apple account in from the app's sheet and answers its app request maker. */
async function appleAppSignIn(local, sub) {
  const { nonce } = await local.nativeSignInNonce();
  const idToken = await signIdentity({ iss: "https://appleid.apple.com", aud: "com.example.app", sub, email: `${sub}@privaterelay.appleid.com`, email_verified: "true", nonce });
  const request = { ip: "203.0.113.9", headers: {}, cookies: {}, authCredentials: "app" };
  const signedIn = await local.nativeSignIn({ provider: "apple", idToken, nonce }, request);
  local.writeSessionCookies({ request, setCookie() {} }, signedIn.session);
  return () => app(request.appSession.accessToken);
}

test("an Apple code no client id is accepted for, or a revoke Apple refuses, deletes nothing", async (t) => {
  const calls = [];
  let revokeStatus = 200;
  const appleFetch = async (url, init) => {
    const body = new URLSearchParams(init.body);
    calls.push([url.replace("https://appleid.apple.com", ""), body.get("client_id"), body.get("code") || body.get("token")]);
    if (url.endsWith("/auth/token")) {
      return body.get("code") === "good-code"
        ? new Response(JSON.stringify({ access_token: "a-apple" }), { status: 200 })
        : new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    }
    return new Response("", { status: revokeStatus });
  };
  const { local } = await service(t, { appleFetch });
  const request = await appleAppSignIn(local, "004.apple");
  const deleted = [];
  const beforeDelete = async (account) => deleted.push(account);

  await assert.rejects(local.deleteAccount(request(), { appleAuthorizationCode: "stale-code" }, { beforeDelete }), {
    status: 400,
    code: "auth.local.account.appleCodeInvalid",
    message: "Apple did not accept this sign-in. Sign in with Apple again, then delete the account."
  });
  assert.deepEqual(calls.splice(0), [
    ["/auth/token", "com.example.web", "stale-code"],
    ["/auth/token", "com.example.app", "stale-code"]
  ], "each client id is tried, and nothing is revoked");

  revokeStatus = 503;
  await assert.rejects(local.deleteAccount(request(), { appleAuthorizationCode: "good-code" }, { beforeDelete }), {
    message: "Apple refused to revoke the account's authorization (503)."
  });
  // Without a refresh token, the access token is the one revoked.
  assert.deepEqual(calls.splice(0), [
    ["/auth/token", "com.example.web", "good-code"],
    ["/auth/revoke", "com.example.web", "a-apple"]
  ]);
  assert.deepEqual(deleted, [], "the application's records stay");
  assert.equal((await local.authenticateRequest(request())).authenticated, true, "the account and its session stay");
});

test("an account without a password needs a sign-in from the last ten minutes", async (t) => {
  // A refused deletion never reaches Apple; a recent sign-in's revocation is answered here, never by Apple itself.
  const calls = [];
  const appleFetch = async (url, init) => {
    const body = new URLSearchParams(init.body);
    calls.push([url.replace("https://appleid.apple.com", ""), body.get("client_id"), body.get("code") || body.get("token")]);
    return url.endsWith("/auth/token")
      ? new Response(JSON.stringify({ refresh_token: "r-apple", access_token: "a-apple" }), { status: 200 })
      : new Response("", { status: 200 });
  };
  const { local } = await service(t, { appleFetch });
  async function appleSignIn(sub) {
    const { nonce } = await local.nativeSignInNonce();
    const idToken = await signIdentity({ iss: "https://appleid.apple.com", aud: "com.example.app", sub, email: `${sub}@privaterelay.appleid.com`, email_verified: "true", nonce });
    const request = { ip: "203.0.113.9", headers: {}, cookies: {}, authCredentials: "app" };
    const signedIn = await local.nativeSignIn({ provider: "apple", idToken, nonce }, request);
    local.writeSessionCookies({ request, setCookie() {} }, signedIn.session);
    return request.appSession.accessToken;
  }
  const old = await appleSignIn("002.apple");
  const recent = await appleSignIn("003.apple");
  const start = Date.now();

  t.mock.timers.enable({ apis: ["Date"], now: start + 9 * 60 * 1000 });
  assert.deepEqual(await local.deleteAccount(app(recent), { appleAuthorizationCode: "y" }), { ok: true, session: null });
  assert.equal((await local.authenticateRequest(app(recent))).authenticated, false);
  assert.deepEqual(calls, [
    ["/auth/token", "com.example.web", "y"],
    ["/auth/revoke", "com.example.web", "r-apple"]
  ], "a recent sign-in's deletion revokes it at Apple");
  const reachedApple = calls.length;

  t.mock.timers.setTime(start + 11 * 60 * 1000);
  await assert.rejects(local.deleteAccount(app(old), { appleAuthorizationCode: "x" }), {
    status: 403,
    code: "auth.local.account.recentSignInRequired"
  });
  assert.equal(calls.length, reachedApple, "a refused deletion never reaches Apple");
  assert.equal((await local.authenticateRequest(app(old))).authenticated, true, "the refusal ends nothing");
});
