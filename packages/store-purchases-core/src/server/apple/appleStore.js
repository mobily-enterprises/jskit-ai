import { readFileSync } from "node:fs";
import { AppStoreServerAPIClient, Environment, SignedDataVerifier, VerificationException, VerificationStatus } from "@apple/app-store-server-library";
import { AppError } from "@jskit-ai/kernel/server/runtime/errors";

// Apple Root CA - G3, from https://www.apple.com/certificateauthority/ (SHA-256 fingerprint
// 63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79). Every signed
// transaction and notification must chain to it.
const APPLE_ROOT_CERTIFICATES = Object.freeze([readFileSync(new URL("../../../certificates/AppleRootCA-G3.cer", import.meta.url))]);

/** The JWS payload, unverified, only to choose which environment's verifier checks it. */
function peekPayload(jws) {
  try {
    return JSON.parse(Buffer.from(String(jws).split(".")[1] || "", "base64url").toString("utf8"));
  } catch {
    return {};
  }
}

/**
 * Verifies signed data a client or the internet presented, answering `refusal` (a 4xx) when it does not verify:
 * anyone can post a forged transaction or notification, which was a 500 server fault before. A check that could not
 * run (Apple's revocation service unreachable, RETRYABLE_VERIFICATION_FAILURE) stays the server's fault.
 * @template T
 * @param {() => Promise<T>} verify
 * @param {() => AppError} refusal
 * @returns {Promise<T>}
 */
async function verifyPresented(verify, refusal) {
  try {
    return await verify();
  } catch (error) {
    if (error instanceof VerificationException && error.status !== VerificationStatus.RETRYABLE_VERIFICATION_FAILURE) {
      throw refusal();
    }
    throw error;
  }
}

const purchaseUnverified = () =>
  new AppError(400, "This App Store purchase could not be verified.", { code: "storePurchases.purchase.unverified" });
const notificationUnverified = () =>
  new AppError(401, "This notification could not be verified.", { code: "storePurchases.notification.unverified" });

/**
 * A verified App Store transaction, as the ledger reads it.
 * @param {Record<string, any>} transaction Apple's JWSTransactionDecodedPayload.
 */
function purchaseOf(transaction) {
  return Object.freeze({
    source: "app_store",
    environment: transaction.environment === Environment.PRODUCTION ? "production" : "sandbox",
    transactionId: String(transaction.transactionId),
    originalTransactionId: String(transaction.originalTransactionId || transaction.transactionId),
    purchaseToken: null,
    storeProductId: String(transaction.productId),
    accountToken: String(transaction.appAccountToken || "").toLowerCase(),
    priceMilli: Number.isSafeInteger(transaction.price) ? transaction.price : null,
    currency: transaction.currency || null,
    storefront: transaction.storefront || null,
    purchasedAt: new Date(transaction.purchaseDate).toISOString(),
    expiresAt: transaction.expiresDate ? new Date(transaction.expiresDate).toISOString() : null,
    revokedAt: transaction.revocationDate ? new Date(transaction.revocationDate).toISOString() : null,
    revocationReason: transaction.revocationReason === undefined ? null : String(transaction.revocationReason)
  });
}

/**
 * The App Store: signed data verified to Apple's root (with online revocation checks in production), and the App
 * Store Server API, which answers a transaction's own current record.
 * @param {object} options
 * @param {{ bundleId: string, appAppleId: number | undefined, issuerId: string, keyId: string, privateKey: string }} options.settings
 * @param {ReadonlyArray<Buffer>} [options.rootCertificates] Apple's roots; tests give their own.
 * @param {boolean} options.onlineChecks
 * @param {(environment: string) => { getTransactionInfo: (id: string) => Promise<{ signedTransactionInfo?: string }> }} [options.apiClient]
 */
function createAppleStore({ settings, rootCertificates = APPLE_ROOT_CERTIFICATES, onlineChecks, apiClient }) {
  const verifiers = new Map();
  const clients = new Map();

  function verifierFor(environment) {
    if (!verifiers.has(environment)) {
      verifiers.set(environment, new SignedDataVerifier([...rootCertificates], onlineChecks, environment, settings.bundleId, settings.appAppleId));
    }
    return verifiers.get(environment);
  }

  function clientFor(environment) {
    if (apiClient) return apiClient(environment);
    if (!clients.has(environment)) {
      clients.set(environment, new AppStoreServerAPIClient(settings.privateKey, settings.keyId, settings.issuerId, settings.bundleId, environment));
    }
    return clients.get(environment);
  }

  /** Apple's environment a payload names: Production or Sandbox, never a local one in a server. */
  function environmentOf(payload) {
    return payload.environment === Environment.PRODUCTION ? Environment.PRODUCTION : Environment.SANDBOX;
  }

  /** A transaction signed by the App Store, verified, then read again from the App Store Server API. */
  async function confirmTransaction(signedTransaction) {
    const environment = environmentOf(peekPayload(signedTransaction));
    const presented = await verifyPresented(() => verifierFor(environment).verifyAndDecodeTransaction(signedTransaction), purchaseUnverified);
    const current = await clientFor(environment).getTransactionInfo(String(presented.transactionId));
    return purchaseOf(await verifierFor(environment).verifyAndDecodeTransaction(String(current.signedTransactionInfo || "")));
  }

  /**
   * An App Store Server Notification V2, verified: its type, subtype, id, and the transaction and renewal it carries.
   * @param {string} signedPayload
   */
  async function readNotification(signedPayload) {
    const environment = environmentOf(peekPayload(signedPayload).data || {});
    const notification = await verifyPresented(() => verifierFor(environment).verifyAndDecodeNotification(signedPayload), notificationUnverified);
    const data = notification.data || {};
    const transaction = data.signedTransactionInfo ? await verifierFor(environment).verifyAndDecodeTransaction(data.signedTransactionInfo) : null;
    const renewal = data.signedRenewalInfo ? await verifierFor(environment).verifyAndDecodeRenewalInfo(data.signedRenewalInfo) : null;
    return Object.freeze({
      id: String(notification.notificationUUID),
      type: String(notification.notificationType),
      subtype: String(notification.subtype || ""),
      purchase: transaction ? purchaseOf(transaction) : null,
      graceEndsAt: renewal?.gracePeriodExpiresDate ? new Date(renewal.gracePeriodExpiresDate).toISOString() : null
    });
  }

  return Object.freeze({ confirmTransaction, readNotification });
}

export { createAppleStore };
