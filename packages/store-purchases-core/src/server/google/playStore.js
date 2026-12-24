import { createHash, sign } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";

const PUBLISHER_SCOPE = "https://www.googleapis.com/auth/androidpublisher";
const API = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications";
const GOOGLE_KEYS = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUERS = Object.freeze(["accounts.google.com", "https://accounts.google.com"]);

/** The key a purchase token is found by: a hash, since a token is longer than an index holds. */
function tokenHash(token) {
  return createHash("sha256").update(String(token)).digest("hex");
}

function epoch(value) {
  return value ? new Date(Number.isNaN(Number(value)) ? value : Number(value)).toISOString() : null;
}

/**
 * Google Play: the Play Developer API as the app's service account (its JSON key), and real-time developer
 * notifications delivered by a Pub/Sub push subscription, whose token Google signs for the configured audience.
 * @param {object} options
 * @param {{ serviceAccount: { client_email: string, private_key: string, token_uri?: string }, packageName: string, notificationAudience: string, notificationServiceAccount: string }} options.settings
 * @param {typeof fetch} options.fetchImpl
 * @param {() => number} options.now
 * @param {(token: string) => Promise<{ email?: string, email_verified?: boolean }>} [options.verifyPushToken] Checks a push's
 *   token's signature, issuer and audience, and answers its claims; tests give their own.
 */
function createPlayStore({ settings, fetchImpl, now, verifyPushToken }) {
  const tokenUri = settings.serviceAccount.token_uri || "https://oauth2.googleapis.com/token";
  let access = null;
  const keys = verifyPushToken ? null : createRemoteJWKSet(new URL(GOOGLE_KEYS));
  const verifySignature = verifyPushToken ||
    (async (token) => (await jwtVerify(token, keys, { issuer: [...GOOGLE_ISSUERS], audience: settings.notificationAudience })).payload);
  // Google signs a token for any audience for any service account that asks: only the push subscription's own account,
  // with its email verified, is believed.
  async function checkPushToken(token) {
    const claims = await verifySignature(token);
    if (claims?.email !== settings.notificationServiceAccount || claims?.email_verified !== true) {
      throw new Error("The push's token is not the push subscription's account's.");
    }
  }

  async function accessToken() {
    const at = now();
    if (access && access.expiresAt - 60_000 > at) return access.value;
    const issuedAt = Math.floor(at / 1000);
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
      iss: settings.serviceAccount.client_email,
      scope: PUBLISHER_SCOPE,
      aud: tokenUri,
      iat: issuedAt,
      exp: issuedAt + 3600
    })}`;
    const assertion = `${unsigned}.${sign("sha256", Buffer.from(unsigned), settings.serviceAccount.private_key).toString("base64url")}`;
    const response = await fetchImpl(tokenUri, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString()
    });
    if (!response.ok) throw new Error(`Google refused the Play service account's token request (${response.status}).`);
    const answer = await response.json();
    access = { value: String(answer.access_token), expiresAt: at + Number(answer.expires_in || 3600) * 1000 };
    return access.value;
  }

  async function call(path, method = "GET") {
    const response = await fetchImpl(`${API}/${encodeURIComponent(settings.packageName)}${path}`, {
      method,
      headers: { authorization: `Bearer ${await accessToken()}`, ...(method === "POST" ? { "content-type": "application/json" } : {}) }
    });
    if (!response.ok) throw new Error(`The Play Developer API answered ${response.status} for ${method} ${path.split("/tokens/")[0]}.`);
    return method === "GET" ? response.json() : null;
  }

  /**
   * A one-time product's purchase as Google's own record states it (`purchases.products.get`).
   * @param {string} productId
   * @param {string} purchaseToken
   */
  async function readProductPurchase(productId, purchaseToken) {
    const record = await call(`/purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}`);
    return Object.freeze({
      source: "google_play",
      // purchaseType 0 is a license tester's test purchase.
      environment: record.purchaseType === 0 ? "sandbox" : "production",
      transactionId: String(record.orderId),
      originalTransactionId: String(record.orderId),
      purchaseToken,
      storeProductId: productId,
      accountToken: String(record.obfuscatedExternalAccountId || "").toLowerCase(),
      priceMilli: null,
      currency: null,
      storefront: record.regionCode || null,
      purchasedAt: epoch(record.purchaseTimeMillis),
      expiresAt: null,
      revokedAt: record.purchaseState === 1 ? new Date(now()).toISOString() : null,
      revocationReason: record.purchaseState === 1 ? "canceled" : null,
      pending: record.purchaseState === 2,
      acknowledged: record.acknowledgementState === 1
    });
  }

  /**
   * A subscription as Google's own record states it (`purchases.subscriptionsv2.get`): its latest order is the
   * transaction, and its state says whether it grants.
   * @param {string} purchaseToken
   */
  async function readSubscription(purchaseToken) {
    const record = await call(`/purchases/subscriptionsv2/tokens/${encodeURIComponent(purchaseToken)}`);
    const [item] = record.lineItems || [];
    const latest = String(record.latestOrderId || "");
    return Object.freeze({
      source: "google_play",
      environment: record.testPurchase ? "sandbox" : "production",
      transactionId: latest,
      // A renewal's order id is the first order's id followed by "..N".
      originalTransactionId: latest.split("..")[0],
      purchaseToken,
      storeProductId: String(item?.productId || ""),
      accountToken: String(record.externalAccountIdentifiers?.obfuscatedExternalAccountId || "").toLowerCase(),
      priceMilli: null,
      currency: null,
      storefront: record.regionCode || null,
      purchasedAt: epoch(record.startTime) || new Date(now()).toISOString(),
      expiresAt: epoch(item?.expiryTime),
      revokedAt: null,
      revocationReason: null,
      state: String(record.subscriptionState || ""),
      pending: record.subscriptionState === "SUBSCRIPTION_STATE_PENDING",
      acknowledged: record.acknowledgementState === "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED"
    });
  }

  /** Acknowledges a purchase, or consumes a consumable, once its grant has committed. */
  function acknowledge({ productId, purchaseToken, kind }) {
    const token = encodeURIComponent(purchaseToken);
    if (kind === "subscription") return call(`/purchases/subscriptions/${encodeURIComponent(productId)}/tokens/${token}:acknowledge`, "POST");
    return call(`/purchases/products/${encodeURIComponent(productId)}/tokens/${token}:${kind === "consumable" ? "consume" : "acknowledge"}`, "POST");
  }

  /**
   * A real-time developer notification pushed by Pub/Sub: its signed token checked for Google and the audience, then
   * its message read. Answers null for a push whose token does not check, and `malformed: true` for a verified push
   * whose data is not JSON.
   * @param {string} authorization The push's Authorization header.
   * @param {{ message?: { data?: string, messageId?: string } }} body
   */
  async function readNotification(authorization, body) {
    const token = /^Bearer\s+(.+)$/iu.exec(String(authorization || ""))?.[1] || "";
    try {
      await checkPushToken(token);
    } catch {
      return null;
    }
    const id = String(body?.message?.messageId || "");
    let message;
    try {
      message = JSON.parse(Buffer.from(String(body?.message?.data || ""), "base64").toString("utf8") || "{}");
    } catch {
      // Verified, but not a notification: answered, so Pub/Sub stops redelivering it.
      return Object.freeze({ id, message: {}, malformed: true });
    }
    if (message?.packageName !== settings.packageName) return null;
    return Object.freeze({ id, message });
  }

  return Object.freeze({ readProductPurchase, readSubscription, acknowledge, readNotification });
}

export { createPlayStore, tokenHash };
