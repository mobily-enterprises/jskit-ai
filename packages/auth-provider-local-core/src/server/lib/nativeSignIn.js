import { createRemoteJWKSet, jwtVerify } from "jose";
import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { normalizeEmail } from "@jskit-ai/auth-core/server/utils";
import { APPLE_ISSUER } from "./appleSignIn.js";

// Sign in with Apple and Google from the phone's own sheet: the app passes the identity token the sheet gave it, and
// the server alone decides who signed in, from the provider's published keys, the issuer, the audience (the app's
// bundle or client ids), the token's age and the nonce the server issued for this sign-in.

const NATIVE_PROVIDERS = Object.freeze({
  apple: Object.freeze({ issuer: [APPLE_ISSUER], keysUrl: "https://appleid.apple.com/auth/keys" }),
  google: Object.freeze({
    issuer: ["https://accounts.google.com", "accounts.google.com"],
    keysUrl: "https://www.googleapis.com/oauth2/v3/certs"
  })
});

/** The providers' own published keys, fetched as needed: what every application uses, and tests replace. */
const PUBLISHED_IDENTITY_KEYS = Object.freeze({});

function unverifiedSignIn() {
  return new AppError(401, "Your sign-in could not be verified. Start again.", { code: "auth.local.oauth.unverified" });
}

async function sha256Hex(text) {
  return Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).toString("hex");
}

/** Apple and Google say "true" or true. */
function isVerified(value) {
  return value === true || value === "true";
}

/**
 * @param {{
 *   audiences: { apple: string[], google: string[] },
 *   keySets?: Record<string, Parameters<typeof jwtVerify>[1]>
 * }} options `audiences` are the ids an identity token may be for; `keySets` replaces the providers' published keys.
 */
function createNativeIdentityVerifier({ audiences, keySets = PUBLISHED_IDENTITY_KEYS }) {
  const fetched = new Map();
  function keySetFor(provider) {
    if (keySets[provider]) return keySets[provider];
    if (!fetched.has(provider)) fetched.set(provider, createRemoteJWKSet(new URL(NATIVE_PROVIDERS[provider].keysUrl)));
    return fetched.get(provider);
  }

  /**
   * The verified identity an identity token names, or a 401.
   * @param {string} provider "apple" or "google".
   * @param {string} idToken
   * @param {string} nonce The nonce the server issued for this sign-in; Apple's token may hold its SHA-256 instead.
   */
  async function verify(provider, idToken, nonce) {
    const definition = Object.hasOwn(NATIVE_PROVIDERS, provider) ? NATIVE_PROVIDERS[provider] : null;
    const audience = definition ? audiences[provider] || [] : [];
    if (!definition || audience.length < 1 || !nonce) {
      throw unverifiedSignIn();
    }
    let claims;
    try {
      ({ payload: claims } = await jwtVerify(String(idToken || ""), keySetFor(provider), { issuer: definition.issuer, audience }));
    } catch {
      throw unverifiedSignIn();
    }
    if (claims.nonce !== nonce && claims.nonce !== await sha256Hex(nonce)) {
      throw unverifiedSignIn();
    }
    const email = normalizeEmail(claims.email);
    if (!claims.sub || !email || !isVerified(claims.email_verified)) {
      throw unverifiedSignIn();
    }
    return { provider, providerSubject: String(claims.sub), email, name: String(claims.name || "").trim().slice(0, 160) };
  }

  return Object.freeze({ verify });
}

export { NATIVE_PROVIDERS, PUBLISHED_IDENTITY_KEYS, createNativeIdentityVerifier };
