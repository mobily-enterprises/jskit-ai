import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { createLocalAuthService, createLocalFileBackend } from "../src/server/lib/index.js";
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

  await assert.rejects(local.nativeSignIn({ provider: "apple", idToken, nonce }, appRequest()), { status: 400 }, "a nonce signs in once");
  const { nonce: browserNonce } = await local.nativeSignInNonce();
  await assert.rejects(local.nativeSignIn({ provider: "apple", idToken, nonce: browserNonce }, { headers: {}, cookies: {} }), { status: 400 }, "only an app's request");
  const { nonce: other } = await local.nativeSignInNonce();
  await assert.rejects(local.nativeSignIn({ provider: "apple", idToken, nonce: other }, appRequest()), { status: 401 }, "the token must carry this nonce");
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
