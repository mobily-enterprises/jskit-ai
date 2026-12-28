import { generateKeyPairSync } from "node:crypto";
import { createAppleStore } from "../../src/server/apple/appleStore.js";
import { createPlayStore } from "../../src/server/google/playStore.js";
import { createAppleTestSigner } from "./appleSigning.js";

const BUNDLE_ID = "com.example.app";
// The keys are made once per test file, not per store: an EC chain shaped as Apple's and a 2048-bit RSA key take most
// of a store's setup, and every store of a file can sign with the same ones.
let appleSigner = null;
let playPrivateKey = null;

/**
 * The App Store as the tests see it: transactions signed with a test chain shaped as Apple's, verified by Apple's own
 * library against that chain's root, and an App Store Server API that answers the transactions `issue` recorded.
 */
function createTestAppStore() {
  appleSigner ||= createAppleTestSigner();
  const signer = appleSigner;
  const recorded = new Map();
  const store = createAppleStore({
    settings: { bundleId: BUNDLE_ID, appAppleId: 123456789, issuerId: "issuer", keyId: "KEY", privateKey: "" },
    rootCertificates: signer.rootCertificates,
    onlineChecks: false,
    apiClient: () => ({
      async getTransactionInfo(transactionId) {
        return { signedTransactionInfo: recorded.get(transactionId) };
      }
    })
  });

  /**
   * A transaction as Apple's JWSTransactionDecodedPayload documents it, signed; the server's API answers the same.
   * @param {Record<string, unknown>} fields
   */
  function issue(fields) {
    const now = Date.parse("2026-12-03T10:00:00Z");
    const transaction = {
      transactionId: "2000000000000001",
      originalTransactionId: fields.transactionId || "2000000000000001",
      bundleId: BUNDLE_ID,
      productId: "com.example.credits100",
      purchaseDate: now,
      originalPurchaseDate: now,
      quantity: 1,
      type: "Consumable",
      inAppOwnershipType: "PURCHASED",
      signedDate: now,
      environment: "Sandbox",
      transactionReason: "PURCHASE",
      storefront: "ITA",
      storefrontId: "143450",
      price: 4990,
      currency: "EUR",
      ...fields
    };
    const signed = signer.sign(transaction);
    recorded.set(String(transaction.transactionId), signed);
    return signed;
  }

  /** An App Store Server Notification V2 carrying a transaction. */
  function notify(notificationType, transactionFields, { subtype, renewalFields } = {}) {
    const signedTransactionInfo = issue(transactionFields);
    const now = Date.parse("2026-12-03T12:00:00Z");
    return signer.sign({
      notificationType,
      ...(subtype ? { subtype } : {}),
      notificationUUID: `uuid-${notificationType}-${transactionFields.transactionId}`,
      version: "2.0",
      signedDate: now,
      data: {
        appAppleId: 123456789,
        bundleId: BUNDLE_ID,
        environment: "Sandbox",
        signedTransactionInfo,
        ...(renewalFields ? { signedRenewalInfo: signer.sign({ originalTransactionId: transactionFields.originalTransactionId, signedDate: now, environment: "Sandbox", ...renewalFields }) } : {})
      }
    });
  }

  return { store, issue, notify, forge: (payload) => signer.sign(payload, { key: signer.forgedKey }) };
}

/**
 * Google Play as the tests see it: the Play Developer API answering `purchases` by token, recording acknowledgements
 * and consumptions, and push tokens checked by `pushTokens`.
 */
function createTestPlayStore() {
  const purchases = new Map();
  const acknowledged = [];
  playPrivateKey ||= generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
  const serviceAccount = {
    client_email: "play@example-app.iam.gserviceaccount.com",
    private_key: playPrivateKey,
    token_uri: "https://oauth2.googleapis.com/token"
  };
  const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const store = createPlayStore({
    settings: { serviceAccount, packageName: BUNDLE_ID, notificationAudience: "https://app.example.com/api/store-purchases/google", notificationServiceAccount: serviceAccount.client_email },
    now: () => Date.parse("2026-12-03T12:00:00Z"),
    // Google's signature checks for each: the push subscription's own account, another account's token Google signed
    // just as well, and one whose email Google never verified.
    verifyPushToken: async (token) => {
      if (token === "valid-push-token") return { email: serviceAccount.client_email, email_verified: true };
      if (token === "another-account-token") return { email: "attacker@evil-project.iam.gserviceaccount.com", email_verified: true };
      if (token === "unverified-email-token") return { email: serviceAccount.client_email, email_verified: false };
      throw new Error("bad token");
    },
    fetchImpl: async (url, init = {}) => {
      if (url === serviceAccount.token_uri) return reply(200, { access_token: "play-token", expires_in: 3600 });
      const action = /:(acknowledge|consume)$/u.exec(url)?.[1];
      const token = decodeURIComponent(url.split("/tokens/")[1].split(":")[0]);
      if (action) {
        acknowledged.push([action, token]);
        return new Response(null, { status: 204 });
      }
      return purchases.has(token) ? reply(200, purchases.get(token)) : reply(404, { error: { status: "NOT_FOUND" } });
    }
  });
  return {
    store,
    acknowledged,
    /** Records a purchase as Google's API answers it. */
    record: (token, body) => purchases.set(token, body),
    /** A Pub/Sub push of a real-time developer notification. */
    push: (message, messageId = "m1") => ({ message: { messageId, data: Buffer.from(JSON.stringify({ version: "1.0", packageName: BUNDLE_ID, ...message })).toString("base64") } })
  };
}

export { createTestAppStore, createTestPlayStore };
