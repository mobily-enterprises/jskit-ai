import { randomUUID } from "node:crypto";
import { resolveActorId } from "@jskit-ai/kernel/server/actions/actionContributorHelpers";
import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { tokenHash } from "./google/playStore.js";
import { matchApple, matchGoogle, parseAppleFinancial, parseGoogleEarnings } from "./reconcile.js";

const INTENT_LIFETIME_MS = 60 * 60 * 1000;
// A non-consumable plan lasts as long as the purchase stands.
const FOREVER = Date.UTC(9999, 11, 31);
const EVENTS = Object.freeze({
  CONFIRMED: "storePurchases.confirmed",
  RENEWED: "storePurchases.renewed",
  REFUNDED: "storePurchases.refunded",
  EXPIRED: "storePurchases.expired"
});

/**
 * Store purchases, decided by this server: a purchase intent names who buys what for whom; a transaction counts only
 * once its store's own server confirms it and it carries an intent this server issued for that product; it is
 * recorded once in the ledger and granted once into payments-core; a refund takes the grant back.
 * @param {object} dependencies
 * @param {ReturnType<typeof import("./ledger.js").createStoreLedger>} dependencies.ledger
 * @param {ReturnType<typeof import("../shared/storeProducts.js").validateStoreProducts>} dependencies.catalogue
 * @param {import("./types.js").StorePurchasesBilling} dependencies.billing
 * @param {ReturnType<typeof import("./apple/appleStore.js").createAppleStore> | null} dependencies.apple
 * @param {ReturnType<typeof import("./google/playStore.js").createPlayStore> | null} dependencies.google
 * @param {"development" | "test" | "staging" | "production"} dependencies.appEnv
 * @param {{ publish: (event: object) => Promise<unknown> }} dependencies.events
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 * @param {object} dependencies.systemOptions
 * @param {() => number} dependencies.now
 */
function createStorePurchases({ ledger, catalogue, billing, apple, google, appEnv, events, logger, systemOptions, now }) {
  const scopeOf = (environment, subjectId) => ({ ...billing.merchantScope(environment === "production" ? "live" : "sandbox"), subjectId });
  const grantReferenceOf = (purchase) => `store:${purchase.source}:${purchase.transactionId}`;

  /**
   * Before buying: the signed-in person may buy this product for this subject, by the same rule as a web checkout.
   * Answers the UUID the store carries back (Apple's appAccountToken, Google's obfuscatedAccountId).
   * @param {{ productId: string, subjectId: string }} input
   */
  async function createIntent({ productId, subjectId }, options) {
    const actor = options.context?.actor || null;
    if (await billing.authorize(actor, { subjectId, action: "checkout" }) !== true) {
      throw new AppError(403, "You can't buy for this account.", { code: "storePurchases.intent.forbidden" });
    }
    if (!Object.hasOwn(catalogue.products, productId)) {
      throw new AppError(404, "This product is not for sale.", { code: "storePurchases.product.unknown" });
    }
    const token = randomUUID();
    const expiresAt = new Date(now() + INTENT_LIFETIME_MS).toISOString();
    await ledger.createIntent({ token, subjectId, productId, expiresAt }, options);
    return Object.freeze({ intentId: token, appAccountToken: token, obfuscatedAccountId: token, expiresAt, buyerId: resolveActorId(options.context) });
  }

  function refuseRealMoneyOutsideProduction(purchase) {
    if (purchase.environment === "production" && appEnv !== "production") {
      throw new AppError(409, "Only production takes real store purchases.", { code: "storePurchases.purchase.productionOnly" });
    }
  }

  /** The intent a purchase carries, when this server issued it for the purchase's product and, at first purchase, in time. */
  async function attributionOf(purchase, product) {
    const intent = product ? await ledger.findIntent(purchase.accountToken, systemOptions) : null;
    if (!intent || intent.productId !== product.id) return null;
    const firstPurchase = purchase.transactionId === purchase.originalTransactionId;
    if (firstPurchase && Date.parse(purchase.purchasedAt) > Date.parse(intent.expiresAt)) return null;
    return intent;
  }

  /** The ledger row's money facts: the price as the store reports it, and the commission estimated from the product's declared rate. */
  function moneyOf(purchase, product) {
    const rate = product ? product.commission[purchase.source] : null;
    const price = purchase.priceMilli;
    const commission = price === null || rate === null ? null : Math.round(price * rate);
    return {
      priceMilli: price,
      currency: purchase.currency,
      priceStatus: price === null ? "awaiting_report" : "reported",
      commissionRate: rate,
      commissionMilli: commission,
      proceedsMilli: commission === null ? null : price - commission,
      moneyStatus: "estimated"
    };
  }

  /** Grants a product's grant into payments-core, once by the transaction's reference; answers whether it was new. */
  async function grant(purchase, product, scope) {
    const reference = grantReferenceOf(purchase);
    const { grant: given } = product;
    if (given.credits) {
      const granted = await billing.payments.grantCredits(scope, { reference, units: given.credits, expiresAt: null });
      return { fresh: !granted.duplicate, units: given.credits };
    }
    const periodEnd = product.kind === "nonConsumable" ? FOREVER : Date.parse(purchase.expiresAt || "") || now();
    const applied = await billing.payments.applyStoreSubscription(scope, {
      id: `${purchase.source}:${purchase.originalTransactionId}`,
      planId: given.plan,
      status: periodEnd > now() ? "active" : "expired",
      periodEnd,
      reference
    });
    const credits = billing.configuration.plans[given.plan]?.renewalCredits || 0;
    if (credits && product.kind === "subscription") {
      await billing.payments.grantCredits(scope, { reference: `${reference}:credits`, units: credits, expiresAt: periodEnd });
    }
    return { fresh: !applied.duplicate, units: credits };
  }

  /**
   * Takes back the renewal credits a subscription period granted (`<reference>:credits`), when its plan grants them.
   * A grant made before the plan gave renewal credits is not there to take back.
   */
  async function revokeRenewalCredits(scope, row, product) {
    if (product.kind !== "subscription" || !billing.configuration.plans[product.grant.plan]?.renewalCredits) return { units: 0, fresh: false };
    try {
      const revoked = await billing.payments.revokeGrant(scope, { reference: `${row.grantReference}:credits` });
      return { units: revoked.revoked, fresh: !revoked.duplicate };
    } catch (error) {
      if (error?.code === "payment_grant_missing") return { units: 0, fresh: false };
      throw error;
    }
  }

  /**
   * Takes a purchase's grant back, as the store's refund or revocation says: credits through revokeGrant (a deficit
   * when spent), a subscription period's renewal credits the same way, and a subscription's or plan's access ended
   * unless `endAccess` is false (a past period's refund, while a later period stands). Once per transaction.
   */
  async function takeBack(row, product, { at, reason, endAccess = true }) {
    const scope = scopeOf(row.environment, row.subjectId);
    let units = 0;
    let fresh = false;
    if (product.grant.credits) {
      const revoked = await billing.payments.revokeGrant(scope, { reference: row.grantReference });
      units = revoked.revoked;
      fresh = !revoked.duplicate;
    } else {
      if (endAccess) {
        const ended = await billing.payments.applyStoreSubscription(scope, {
          id: `${row.source}:${row.originalTransactionId}`,
          planId: product.grant.plan,
          status: "revoked",
          periodEnd: Date.parse(at),
          reference: `${row.grantReference}:revoked`
        });
        fresh = !ended.duplicate;
      }
      const credits = await revokeRenewalCredits(scope, row, product);
      units = credits.units;
      fresh = fresh || credits.fresh;
    }
    await ledger.update(row.id, { refundState: "refunded", refundedAt: at, refundReason: reason, takeBackReference: `${row.grantReference}:revoked` }, systemOptions);
    if (fresh) {
      const { balance } = await billing.payments.inspect(scope);
      await events.publish({ type: EVENTS.REFUNDED, source: row.source, transactionId: row.transactionId, subjectId: row.subjectId, units, balanceAfter: balance });
    }
    return Object.freeze({ status: "refunded", units });
  }

  /**
   * A confirmed purchase, from the client or a store notification: recorded once, granted once, taken back when the
   * store revoked it. A purchase without an intent this server issued is recorded as unattributed and grants nothing.
   * @param {Readonly<Record<string, any>>} purchase As the store's own server stated it.
   */
  async function processPurchase(purchase) {
    refuseRealMoneyOutsideProduction(purchase);
    if (purchase.pending) return Object.freeze({ status: "pending" });
    const product = catalogue.byStoreId(purchase.source, purchase.storeProductId);
    const intent = await attributionOf(purchase, product);
    const row = await ledger.recordOnce({
      id: `${purchase.source}:${purchase.environment}:${purchase.transactionId}`,
      source: purchase.source,
      environment: purchase.environment,
      transactionId: purchase.transactionId,
      originalTransactionId: purchase.originalTransactionId,
      purchaseToken: purchase.purchaseToken,
      purchaseTokenHash: purchase.purchaseToken ? tokenHash(purchase.purchaseToken) : null,
      productId: product?.id || null,
      storeProductId: purchase.storeProductId,
      storefront: purchase.storefront,
      buyerUserId: intent ? String(intent.userId) : null,
      subjectId: intent?.subjectId || null,
      attributed: Boolean(intent),
      ...moneyOf(purchase, product),
      purchasedAt: purchase.purchasedAt,
      expiresAt: purchase.expiresAt
    }, systemOptions);
    if (!row.attributed) {
      logger.warn({ source: row.source, transactionId: row.transactionId, storeProductId: row.storeProductId },
        "A store purchase carries no purchase intent this server issued for its product: recorded, nothing granted. Support should look at it.");
      return Object.freeze({ status: "unattributed", ledgerId: row.id });
    }
    if (purchase.revokedAt) {
      if (!row.grantReference) {
        await ledger.update(row.id, { refundState: "refunded", refundedAt: purchase.revokedAt, refundReason: purchase.revocationReason }, systemOptions);
        return Object.freeze({ status: "refunded", units: 0 });
      }
      return row.refundState ? Object.freeze({ status: "refunded", units: 0 }) : takeBack(row, product, { at: purchase.revokedAt, reason: purchase.revocationReason });
    }
    const scope = scopeOf(row.environment, row.subjectId);
    const { fresh, units } = await grant(purchase, product, scope);
    if (!row.grantReference) await ledger.update(row.id, { grantReference: grantReferenceOf(purchase) }, systemOptions);
    if (fresh) {
      const renewal = purchase.transactionId !== purchase.originalTransactionId;
      await events.publish({ type: renewal ? EVENTS.RENEWED : EVENTS.CONFIRMED, source: row.source, transactionId: row.transactionId, subjectId: row.subjectId, productId: product.id, units });
    }
    await acknowledgeOnce(purchase, product, row);
    return Object.freeze({ status: "granted", ledgerId: row.id, productId: product.id, subjectId: row.subjectId, finish: true });
  }

  /** Google acknowledges (or consumes) after the grant commits; Apple's transaction the app itself finishes. */
  async function acknowledgeOnce(purchase, product, row) {
    if (purchase.source !== "google_play" || row.acknowledgedAt || (purchase.acknowledged && product.kind !== "consumable")) return;
    await google.acknowledge({ productId: purchase.storeProductId, purchaseToken: purchase.purchaseToken, kind: product.kind });
    await ledger.update(row.id, { acknowledgedAt: new Date(now()).toISOString() }, systemOptions);
  }

  function requireStore(store) {
    if (!store) throw new AppError(503, "Purchases from this store are not configured on this server.", { code: "storePurchases.store.unconfigured" });
    return store;
  }

  /** The app's App Store transaction (StoreKit 2's signed transaction), confirmed with Apple. */
  async function confirmAppleTransaction({ signedTransaction }) {
    return processPurchase(await requireStore(apple).confirmTransaction(signedTransaction));
  }

  /** The app's Google Play purchase (its product and purchase token), confirmed with Google. */
  async function confirmGooglePurchase({ productId, purchaseToken }) {
    const play = requireStore(google);
    const product = catalogue.byStoreId("google_play", productId);
    const purchase = product?.kind === "subscription" ? await play.readSubscription(purchaseToken) : await play.readProductPurchase(productId, purchaseToken);
    return processPurchase(purchase);
  }

  /** A subscription that stopped granting (expired, or in the store's billing retry), recorded and announced once. */
  async function updateSubscription(purchase, status, periodEnd, eventId) {
    const read = (transactionId) => ledger.read(`${purchase.source}:${purchase.environment}:${transactionId}`, systemOptions);
    // The latest renewal may never have been recorded (its notification missed): the subscription's first row attributes it.
    const row = await read(purchase.transactionId) ||
      (purchase.originalTransactionId && purchase.originalTransactionId !== purchase.transactionId ? await read(purchase.originalTransactionId) : null);
    const product = catalogue.byStoreId(purchase.source, purchase.storeProductId);
    if (!row?.attributed || !product?.grant.plan) return Object.freeze({ status: "ignored" });
    const applied = await billing.payments.applyStoreSubscription(scopeOf(row.environment, row.subjectId), {
      id: `${row.source}:${row.originalTransactionId}`,
      planId: product.grant.plan,
      status,
      periodEnd,
      reference: `store-notification:${eventId}`
    });
    if (!applied.duplicate && status === "expired") {
      await events.publish({ type: EVENTS.EXPIRED, source: row.source, transactionId: row.transactionId, subjectId: row.subjectId, productId: product.id });
    }
    return Object.freeze({ status });
  }

  /** An App Store Server Notification V2, verified to Apple's root. */
  async function receiveAppleNotification({ signedPayload }) {
    const notification = await requireStore(apple).readNotification(signedPayload);
    const { purchase } = notification;
    if (!purchase) return Object.freeze({ status: "ignored" });
    if (["EXPIRED", "GRACE_PERIOD_EXPIRED"].includes(notification.type)) {
      return updateSubscription(purchase, "expired", Date.parse(purchase.expiresAt || "") || now(), notification.id);
    }
    if (notification.type === "DID_FAIL_TO_RENEW" && notification.subtype === "GRACE_PERIOD" && notification.graceEndsAt) {
      return updateSubscription(purchase, "grace", Date.parse(notification.graceEndsAt), notification.id);
    }
    if (["SUBSCRIBED", "DID_RENEW", "ONE_TIME_CHARGE", "REFUND", "REVOKE"].includes(notification.type)) {
      return processPurchase(purchase);
    }
    return Object.freeze({ status: "ignored" });
  }

  /** A Google Play real-time developer notification; null when its push token does not check. */
  async function receiveGoogleNotification(authorization, body) {
    const notification = await requireStore(google).readNotification(authorization, body);
    if (!notification) return null;
    if (notification.malformed) {
      logger.warn({ messageId: notification.id }, "A verified Google Play notification's data is not JSON: ignored.");
      return Object.freeze({ status: "ignored" });
    }
    const { message } = notification;
    if (message.voidedPurchaseNotification) {
      // A subscription's renewals share its purchase token; the notification names the voided order.
      const { purchaseToken, orderId } = message.voidedPurchaseNotification;
      const [row] = await ledger.findByPurchaseToken(tokenHash(purchaseToken), { orderId: String(orderId || "") }, systemOptions);
      const product = row ? catalogue.byStoreId("google_play", row.storeProductId) : null;
      if (!row?.attributed || !product || !row.grantReference || row.refundState) return Object.freeze({ status: "ignored" });
      // A past order's refund leaves the current period's access: Google revokes access with a subscription notification.
      const endAccess = product.kind !== "subscription" || (await google.readSubscription(purchaseToken)).transactionId === row.transactionId;
      return takeBack(row, product, { at: new Date(now()).toISOString(), reason: String(message.voidedPurchaseNotification.refundType ?? "voided"), endAccess });
    }
    if (message.subscriptionNotification) {
      const purchase = await google.readSubscription(message.subscriptionNotification.purchaseToken);
      if (purchase.state === "SUBSCRIPTION_STATE_EXPIRED") return updateSubscription(purchase, "expired", Date.parse(purchase.expiresAt || "") || now(), notification.id);
      if (purchase.state === "SUBSCRIPTION_STATE_IN_GRACE_PERIOD") return updateSubscription(purchase, "grace", Date.parse(purchase.expiresAt || "") || now(), notification.id);
      return processPurchase(purchase);
    }
    if (message.oneTimeProductNotification) {
      const { sku, purchaseToken } = message.oneTimeProductNotification;
      return processPurchase(await google.readProductPurchase(sku, purchaseToken));
    }
    return Object.freeze({ status: "ignored" });
  }

  /**
   * Matches a store's financial report with the ledger, as someone the application lets reconcile: fills each matched
   * row's reported money and marks it reconciled, and answers the differences (orders or products missing on either
   * side, amounts that differ, refunds the server never heard of).
   * @param {{ source: "app_store" | "google_play", environment: "sandbox" | "production", reportName: string, report: string, from: string, before: string }} input
   */
  async function reconcileReport({ source, environment, reportName, report, from, before }, options) {
    if (await billing.authorize(options.context?.actor || null, { subjectId: "", action: "reconcile" }) !== true) {
      throw new AppError(403, "You can't reconcile store purchases.", { code: "storePurchases.reconcile.forbidden" });
    }
    if (source === "google_play") {
      const orders = parseGoogleEarnings(report);
      const rows = await ledger.findTransactions({ source, environment, transactionIds: orders.map((order) => order.orderId) }, systemOptions);
      const matched = matchGoogle(orders, rows, reportName);
      await ledger.updateMany(matched.changes, systemOptions);
      return Object.freeze({ reconciled: matched.changes.length, differences: Object.freeze(matched.differences) });
    }
    if (Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(before))) {
      throw new AppError(400, "The report's period needs two dates, such as 2026-11-01.", { code: "storePurchases.reconcile.periodInvalid" });
    }
    const period = { source, environment, from: new Date(from).toISOString(), before: new Date(before).toISOString() };
    const { matched, differences } = matchApple(parseAppleFinancial(report), await ledger.unitsInPeriod(period, systemOptions));
    let reconciled = 0;
    for (const { productId, share, period: reportPeriod } of matched) {
      reconciled += await ledger.markReconciled(period, productId,
        { reportProceedsMilli: share, moneyStatus: "reconciled", reportName, reportPeriod, payoutPeriod: reportPeriod }, systemOptions);
    }
    return Object.freeze({ reconciled, differences: Object.freeze(differences) });
  }

  /** The products for sale, with their store ids and kinds, for the app to show and buy. */
  async function listProducts() {
    return Object.freeze(Object.values(catalogue.products).map(({ id, kind, appStoreProductId, playProductId }) =>
      Object.freeze({ id, kind, appStoreProductId, playProductId })));
  }

  return Object.freeze({
    listProducts,
    reconcileReport,
    createIntent,
    confirmAppleTransaction,
    confirmGooglePurchase,
    receiveAppleNotification,
    receiveGoogleNotification,
    processPurchase
  });
}

export { createStorePurchases };
