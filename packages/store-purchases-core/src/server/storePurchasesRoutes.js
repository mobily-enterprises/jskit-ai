import { withStandardErrorResponses } from "@jskit-ai/http-runtime/shared/validators/errorResponses";
import { ACTION_CONFIRM_APPLE, ACTION_CONFIRM_GOOGLE, ACTION_CREATE_INTENT, ACTION_LIST_PRODUCTS, ACTION_RECONCILE } from "./storePurchasesActions.js";
import { appleTransactionInput, createIntentInput, googlePurchaseInput, reconcileInput } from "./inputSchemas.js";

const STORE_PURCHASE_PATHS = Object.freeze({
  PRODUCTS: "/api/store-purchases/products",
  INTENTS: "/api/store-purchases/intents",
  APPLE_TRANSACTIONS: "/api/store-purchases/apple/transactions",
  GOOGLE_PURCHASES: "/api/store-purchases/google/purchases",
  APPLE_NOTIFICATIONS: "/api/store-purchases/apple",
  GOOGLE_NOTIFICATIONS: "/api/store-purchases/google",
  RECONCILE: "/api/store-purchases/reconcile"
});

/**
 * The app's routes, each running its action as the signed-in person: a purchase intent, then the confirmation of a
 * StoreKit transaction or a Play purchase.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeRouter} router
 */
function registerStorePurchaseRoutes(router) {
  const command = (path, actionId, body, summary) => router.register("POST", path, {
    auth: "required",
    actionId,
    meta: { tags: ["store-purchases"], summary },
    body,
    responses: withStandardErrorResponses({}, { includeValidation400: true }),
    rateLimit: { max: 30, timeWindow: "1 minute" }
  }, async function (request, reply) {
    reply.code(200).send(await request.executeAction({ actionId, input: request.input.body }));
  });
  router.register("GET", STORE_PURCHASE_PATHS.PRODUCTS, {
    auth: "required",
    actionId: ACTION_LIST_PRODUCTS,
    meta: { tags: ["store-purchases"], summary: "List the products for sale in the stores." }
  }, async function listProducts(request, reply) {
    reply.code(200).send(await request.executeAction({ actionId: ACTION_LIST_PRODUCTS, input: {} }));
  });
  command(STORE_PURCHASE_PATHS.INTENTS, ACTION_CREATE_INTENT, createIntentInput, "Record who buys which product for which account, before a store purchase.");
  command(STORE_PURCHASE_PATHS.APPLE_TRANSACTIONS, ACTION_CONFIRM_APPLE, appleTransactionInput, "Confirm an App Store transaction with Apple and grant it once.");
  command(STORE_PURCHASE_PATHS.GOOGLE_PURCHASES, ACTION_CONFIRM_GOOGLE, googlePurchaseInput, "Confirm a Google Play purchase with Google and grant it once.");
  // `jskit store-purchases reconcile` sends a downloaded financial report here with a service key, acting as a person
  // the application's authorize lets reconcile.
  router.register("POST", STORE_PURCHASE_PATHS.RECONCILE, {
    auth: "required",
    config: { credentials: "bearer" },
    actionId: ACTION_RECONCILE,
    meta: { tags: ["store-purchases"], summary: "Match a store's financial report with the ledger." },
    body: reconcileInput,
    bodyLimit: 25 * 1024 * 1024,
    responses: withStandardErrorResponses({}, { includeValidation400: true }),
    rateLimit: { max: 10, timeWindow: "1 minute" }
  }, async function reconcile(request, reply) {
    reply.code(200).send(await request.executeAction({ actionId: ACTION_RECONCILE, input: request.input.body }));
  });
}

/**
 * The stores' own notifications: public, without CSRF, since each proves itself (Apple's payload signed to Apple's
 * root, Google's push token signed by Google for this server's audience).
 * @param {import("@jskit-ai/kernel/server/types").RuntimeRouter} router
 * @param {{ storePurchases: import("./types.js").StorePurchases }} dependencies
 */
function registerStoreNotificationRoutes(router, { storePurchases }) {
  router.register("POST", STORE_PURCHASE_PATHS.APPLE_NOTIFICATIONS, {
    auth: "public",
    csrfProtection: false,
    meta: { tags: ["store-purchases"], summary: "Receive App Store Server Notifications V2." }
  }, async function receiveAppleNotification(request, reply) {
    await storePurchases.receiveAppleNotification({ signedPayload: String(request.body?.signedPayload || "") });
    reply.code(200).send({ ok: true });
  });
  router.register("POST", STORE_PURCHASE_PATHS.GOOGLE_NOTIFICATIONS, {
    auth: "public",
    csrfProtection: false,
    meta: { tags: ["store-purchases"], summary: "Receive Google Play real-time developer notifications." }
  }, async function receiveGoogleNotification(request, reply) {
    const result = await storePurchases.receiveGoogleNotification(request.headers.authorization, request.body);
    reply.code(result ? 200 : 401).send(result ? { ok: true } : { code: "storePurchases.notification.unverified" });
  });
}

export { STORE_PURCHASE_PATHS, registerStoreNotificationRoutes, registerStorePurchaseRoutes };
