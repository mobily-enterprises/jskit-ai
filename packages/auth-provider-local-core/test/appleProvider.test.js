import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createLocalAuthRegisterHookDecorator, createLocalAuthService, createLocalFileBackend } from "../src/server/lib/index.js";
import { resolveOAuthProviders } from "../src/server/lib/oauth.js";
import { localServiceOptions } from "../test-support/localService.js";

const keys = await generateKeyPair("RS256");
const keySet = createLocalJWKSet({ keys: [{ ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256" }] });
const sign = (claims) => new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuedAt().setExpirationTime("5m").sign(keys.privateKey);
const appRequest = () => ({ ip: "203.0.113.9", headers: {}, cookies: {}, authCredentials: "app" });

async function service(t) {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-local-apple-"));
  t.after(() => fs.rm(storeDir, { recursive: true, force: true }));
  return createLocalAuthService({
    ...localServiceOptions({ env: { AUTH_APPLE_APP_AUDIENCES: "com.example.app", AUTH_GOOGLE_APP_AUDIENCES: "google-app-id" } }),
    backend: createLocalFileBackend({ storeDir }),
    identityKeySets: { apple: keySet, google: keySet }
  });
}

test("Sign in with Apple is configured by its four settings together, first among the providers", () => {
  const providers = resolveOAuthProviders({
    AUTH_APPLE_CLIENT_ID: "com.example.web",
    AUTH_APPLE_TEAM_ID: "TEAM",
    AUTH_APPLE_KEY_ID: "KEY",
    AUTH_APPLE_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----",
    AUTH_GOOGLE_CLIENT_ID: "g",
    AUTH_GOOGLE_CLIENT_SECRET: "s"
  });
  assert.deepEqual(providers.map((provider) => provider.id), ["apple", "google"]);
  assert.equal(providers[0].privateKey, "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----", "escaped line breaks become real ones");
  assert.throws(() => resolveOAuthProviders({ AUTH_APPLE_CLIENT_ID: "com.example.web" }), /AUTH_APPLE_TEAM_ID/u);
});

test("an app signs in from the phone's Apple sheet with a nonce the server issued, once", async (t) => {
  const local = await service(t);
  const { nonce } = await local.nativeSignInNonce();
  const idToken = await sign({ iss: "https://appleid.apple.com", aud: "com.example.app", sub: "001.apple", email: "ada@privaterelay.appleid.com", email_verified: "true", nonce });
  const request = appRequest();
  const signedIn = await local.nativeSignIn({ provider: "apple", idToken, nonce, name: "Ada Lovelace" }, request);
  assert.equal(signedIn.actor.email, "ada@privaterelay.appleid.com", "a private relay address is the account's email");
  assert.equal(signedIn.actor.displayName, "Ada Lovelace", "the first sign-in's name is kept");
  local.writeSessionCookies({ request, setCookie: () => assert.fail("no cookie for an app") }, signedIn.session);
  assert.ok(request.appSession.accessToken);

  const expired = { status: 400, code: "auth.local.native.expired", message: "This sign-in took too long. Start again." };
  await assert.rejects(local.nativeSignIn({ provider: "apple", idToken, nonce }, appRequest()), expired, "a nonce signs in once");
  const { nonce: browserNonce } = await local.nativeSignInNonce();
  await assert.rejects(local.nativeSignIn({ provider: "apple", idToken, nonce: browserNonce }, { headers: {}, cookies: {} }),
    { status: 400, code: "auth.local.native.appOnly", message: "This sign-in is for the app." }, "only an app's request");
  const { nonce: other } = await local.nativeSignInNonce();
  await assert.rejects(local.nativeSignIn({ provider: "apple", idToken, nonce: other }, appRequest()),
    { status: 401, code: "auth.local.oauth.unverified", message: "Your sign-in could not be verified. Start again." }, "the token must carry this nonce");
});

test("a first sign-in from the phone's sheet runs the register hook once, as register does; a later one does not", async (t) => {
  const registered = [];
  const local = createLocalAuthRegisterHookDecorator({
    logger: silentLogger,
    hook: { blocking: true, handle: (payload) => registered.push(payload.actor.email) }
  }).decorateAuthService(await service(t));
  const signIn = async () => {
    const { nonce } = await local.nativeSignInNonce();
    const idToken = await sign({ iss: "https://accounts.google.com", aud: "google-app-id", sub: "g-1", email: "grace@example.com", email_verified: true, nonce });
    return local.nativeSignIn({ provider: "google", idToken, nonce }, appRequest());
  };

  const first = await signIn();
  assert.equal(first.registered, true);
  assert.deepEqual(registered, ["grace@example.com"]);
  const second = await signIn();
  assert.equal(second.registered, false);
  assert.deepEqual(registered, ["grace@example.com"], "signing in again registers nobody");
});

test("Apple's notification ends the account's sessions when consent is revoked, and unlinks Apple when the Apple account is deleted", async (t) => {
  const local = await service(t);
  const { nonce } = await local.nativeSignInNonce();
  const idToken = await sign({ iss: "https://appleid.apple.com", aud: "com.example.app", sub: "001.apple", email: "ada@example.com", email_verified: true, nonce });
  const request = appRequest();
  const signedIn = await local.nativeSignIn({ provider: "apple", idToken, nonce }, request);
  local.writeSessionCookies({ request }, signedIn.session);
  const signedInRequest = { headers: { authorization: `Bearer ${request.appSession.accessToken}` }, cookies: {}, authCredentials: "app" };
  assert.equal((await local.authenticateRequest(signedInRequest)).authenticated, true);

  const notify = async (type) => local.appleNotification(await sign({ iss: "https://appleid.apple.com", aud: "com.example.app", events: JSON.stringify({ type, sub: "001.apple" }) }));
  assert.deepEqual(await notify("email-disabled"), { ok: true });
  assert.equal((await local.authenticateRequest({ ...signedInRequest })).authenticated, true, "other events change nothing");
  await notify("consent-revoked");
  assert.equal((await local.authenticateRequest({ ...signedInRequest })).authenticated, false);
  await notify("account-delete");
  const { nonce: again } = await local.nativeSignInNonce();
  const relinked = await local.nativeSignIn({ provider: "apple", idToken: await sign({ iss: "https://appleid.apple.com", aud: "com.example.app", sub: "001.apple", email: "ada@example.com", email_verified: true, nonce: again }), nonce: again }, appRequest());
  assert.equal(relinked.actor.email, "ada@example.com", "a later Apple sign-in links again by its verified email");
  await assert.rejects(local.appleNotification("not-a-jwt"), { status: 401 });
});

test("Apple's notification is refused as not configured where Sign in with Apple is not set up", async (t) => {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-local-apple-"));
  t.after(() => fs.rm(storeDir, { recursive: true, force: true }));
  const local = createLocalAuthService({ ...localServiceOptions(), backend: createLocalFileBackend({ storeDir }), identityKeySets: { apple: keySet } });
  const payload = await sign({ iss: "https://appleid.apple.com", aud: "com.example.app", events: JSON.stringify({ type: "consent-revoked", sub: "001.apple" }) });
  await assert.rejects(local.appleNotification(payload),
    { status: 404, code: "auth.local.apple.unconfigured", message: "Sign in with Apple is not configured." });
});
