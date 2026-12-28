import assert from "node:assert/strict";
import test from "node:test";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { createNativeIdentityVerifier } from "../src/server/lib/nativeSignIn.js";
import { createAppleClientSecret, readAppleNotification } from "../src/server/lib/appleSignIn.js";

const keys = await generateKeyPair("RS256");
const otherKeys = await generateKeyPair("RS256");
const publicJwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256" };
const keySet = createLocalJWKSet({ keys: [publicJwk] });

function idToken(claims, { key = keys.privateKey, expiresIn = "5m" } = {}) {
  return new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuedAt().setExpirationTime(expiresIn).sign(key);
}

const verifier = createNativeIdentityVerifier({
  audiences: { apple: ["com.example.app"], google: ["123-web.apps.googleusercontent.com"] },
  keySets: { apple: keySet, google: keySet }
});

test("an Apple or Google identity token from the native sheet signs in its verified subject", async () => {
  const apple = await verifier.verify("apple", await idToken({ iss: "https://appleid.apple.com", aud: "com.example.app", sub: "001.apple", email: "Ada@privaterelay.appleid.com", email_verified: "true", nonce: "n1" }), "n1");
  assert.deepEqual(apple, { provider: "apple", providerSubject: "001.apple", email: "ada@privaterelay.appleid.com", name: "" });
  const google = await verifier.verify("google", await idToken({ iss: "https://accounts.google.com", aud: "123-web.apps.googleusercontent.com", sub: "g1", email: "ada@example.com", email_verified: true, name: "Ada", nonce: "n2" }), "n2");
  assert.equal(google.providerSubject, "g1");
  assert.equal(google.name, "Ada");
});

test("Apple's hashed nonce matches the nonce the server issued", async () => {
  const hashed = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("raw-nonce"))).toString("hex");
  const identity = await verifier.verify("apple", await idToken({ iss: "https://appleid.apple.com", aud: "com.example.app", sub: "001", email: "a@b.c", email_verified: true, nonce: hashed }), "raw-nonce");
  assert.equal(identity.providerSubject, "001");
});

test("a wrong audience, issuer, nonce, signature, an expired token, an unverified email or an unknown provider is refused", async () => {
  const base = { iss: "https://appleid.apple.com", aud: "com.example.app", sub: "001", email: "a@b.c", email_verified: true, nonce: "n" };
  const refused = [
    ["apple", await idToken({ ...base, aud: "com.other.app" }), "n"],
    ["apple", await idToken({ ...base, iss: "https://evil.example" }), "n"],
    ["apple", await idToken(base), "another nonce"],
    ["apple", await idToken(base, { key: otherKeys.privateKey }), "n"],
    ["apple", await idToken(base, { expiresIn: "-1m" }), "n"],
    ["apple", await idToken({ ...base, email_verified: "false" }), "n"],
    ["github", await idToken(base), "n"]
  ];
  for (const [provider, token, nonce] of refused) {
    await assert.rejects(verifier.verify(provider, token, nonce),
      { status: 401, code: "auth.local.oauth.unverified", message: "Your sign-in could not be verified. Start again." }, `${provider} ${nonce}`);
  }
});

test("Apple's client secret is an ES256 JWT from the team, for the client, signed with the .p8 key", async () => {
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const pkcs8 = await (await import("jose")).exportPKCS8(privateKey);
  const secret = await createAppleClientSecret({ teamId: "TEAM123", keyId: "KEY123", clientId: "com.example.web", privateKey: pkcs8 });
  const { jwtVerify } = await import("jose");
  const { payload, protectedHeader } = await jwtVerify(secret, publicKey, { issuer: "TEAM123", audience: "https://appleid.apple.com", subject: "com.example.web" });
  assert.equal(protectedHeader.alg, "ES256");
  assert.equal(protectedHeader.kid, "KEY123");
  assert.ok(payload.exp - payload.iat <= 3600);
});

test("Apple's server notification is read only when Apple signed it for this client", async () => {
  const events = JSON.stringify({ type: "consent-revoked", sub: "001.apple", event_time: 1 });
  const payload = await idToken({ iss: "https://appleid.apple.com", aud: "com.example.web", events });
  assert.deepEqual(await readAppleNotification(payload, { clientIds: ["com.example.web"], keySet }), { type: "consent-revoked", sub: "001.apple" });
  await assert.rejects(readAppleNotification(payload, { clientIds: ["com.other"], keySet }), { status: 401 });
});
