import { SignJWT, createRemoteJWKSet, importPKCS8, jwtVerify } from "jose";
import { AppError } from "@jskit-ai/kernel/server/runtime/errors";

// Sign in with Apple's own parts: the client secret Apple asks for instead of a fixed one (a short-lived ES256 JWT
// signed with the team's .p8 key), and its server-to-server notifications (consent revoked, account deleted).

const APPLE_ISSUER = "https://appleid.apple.com";
const APPLE_KEYS_URL = new URL("https://appleid.apple.com/auth/keys");
const CLIENT_SECRET_TTL_SECONDS = 60 * 60;

function unverifiedNotification() {
  return new AppError(401, "This notification could not be verified.", { code: "auth.local.apple.notificationUnverified" });
}

/**
 * Apple's keys, fetched from Apple and cached as jose caches them.
 * @returns {ReturnType<typeof createRemoteJWKSet>}
 */
function appleKeySet() {
  return createRemoteJWKSet(APPLE_KEYS_URL);
}

/**
 * The client secret for Apple's token endpoint: an ES256 JWT from the team, about the client, valid an hour.
 * @param {{ teamId: string, keyId: string, clientId: string, privateKey: string }} apple `privateKey` is the .p8 key's
 *   PEM text.
 */
async function createAppleClientSecret({ teamId, keyId, clientId, privateKey }) {
  return new SignJWT({})
    .setProtectedHeader({ alg: "ES256", kid: keyId })
    .setIssuer(teamId)
    .setSubject(clientId)
    .setAudience(APPLE_ISSUER)
    .setIssuedAt()
    .setExpirationTime(`${CLIENT_SECRET_TTL_SECONDS}s`)
    .sign(await importPKCS8(privateKey, "ES256"));
}

/**
 * The event an Apple server notification carries, once its signature, issuer and audience check out.
 * @param {string} payload The notification's signed `payload`.
 * @param {{ clientIds: string[], keySet: Parameters<typeof jwtVerify>[1] }} options
 * @returns {Promise<{ type: string, sub: string }>}
 */
async function readAppleNotification(payload, { clientIds, keySet }) {
  let claims;
  try {
    ({ payload: claims } = await jwtVerify(String(payload || ""), keySet, { issuer: APPLE_ISSUER, audience: clientIds }));
  } catch {
    throw unverifiedNotification();
  }
  let events;
  try {
    events = typeof claims.events === "string" ? JSON.parse(claims.events) : claims.events;
  } catch {
    throw unverifiedNotification();
  }
  return { type: String(events?.type || ""), sub: String(events?.sub || "") };
}

/**
 * Revokes the person's Sign in with Apple authorization, as Apple requires when an account is deleted: a fresh
 * authorization code from Apple's sign-in (the phone's sheet asks again at deletion) is exchanged for a token, which is
 * revoked. The code was issued to the web's Services ID or to one of the apps' bundle ids, so each is tried in turn.
 * Refused (400) when none accepts the code.
 * @param {object} options
 * @param {{ teamId: string, keyId: string, privateKey: string }} options.apple
 * @param {ReadonlyArray<string>} options.clientIds
 * @param {string} options.authorizationCode
 * @param {typeof fetch} options.fetchImpl
 */
async function revokeAppleAuthorization({ apple, clientIds, authorizationCode, fetchImpl }) {
  for (const clientId of clientIds) {
    const clientSecret = await createAppleClientSecret({ ...apple, clientId });
    const form = (fields) => ({
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...fields }).toString()
    });
    const exchanged = await fetchImpl(`${APPLE_ISSUER}/auth/token`, form({ grant_type: "authorization_code", code: authorizationCode }));
    if (!exchanged.ok) continue;
    const tokens = await exchanged.json();
    const [token, hint] = tokens.refresh_token ? [tokens.refresh_token, "refresh_token"] : [tokens.access_token, "access_token"];
    const revoked = await fetchImpl(`${APPLE_ISSUER}/auth/revoke`, form({ token, token_type_hint: hint }));
    if (!revoked.ok) throw new Error(`Apple refused to revoke the account's authorization (${revoked.status}).`);
    return;
  }
  throw new AppError(400, "Apple did not accept this sign-in. Sign in with Apple again, then delete the account.", { code: "auth.local.account.appleCodeInvalid" });
}

export { APPLE_ISSUER, appleKeySet, createAppleClientSecret, readAppleNotification, revokeAppleAuthorization };
