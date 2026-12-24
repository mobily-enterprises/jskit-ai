/**
 * The store_purchase_ledger and store_purchase_intents queries, on their handles. The ledger is reached only through
 * the system context; an intent is created as its buyer and read back by its token through the system context.
 * @param {{ storePurchaseLedger: import("@jskit-ai/resource-runtime/server/types").ResourceHandle, storePurchaseIntents: import("@jskit-ai/resource-runtime/server/types").ResourceHandle }} handles
 */
function createStoreLedger({ storePurchaseLedger, storePurchaseIntents }) {
  /** The transaction's row, created once: a repeat answers the row that exists. */
  function recordOnce(row, options) {
    return storePurchaseLedger.findOrCreate(row, options);
  }

  function read(id, options) {
    return storePurchaseLedger.get(id, {}, { ...options, missing: "skip" });
  }

  function update(id, changes, options) {
    return storePurchaseLedger.patch(id, changes, options);
  }

  /** Each row's own changes (`[{ id, ...changes }]`), from reconciliation. */
  function updateMany(rows, options) {
    return rows.length ? storePurchaseLedger.patchMany(rows, options) : Promise.resolve([]);
  }

  /** The rows of one Google purchase token, newest first; with `orderId`, only that order's. */
  function findByPurchaseToken(hash, { orderId = "" }, options) {
    const filters = orderId ? { purchaseTokenHash: hash, transactionIds: [orderId] } : { purchaseTokenHash: hash };
    return storePurchaseLedger.queryAll({ filters, sort: ["-purchasedAt"] }, options);
  }

  /** The rows of these transactions in one store environment, for matching a report. */
  function findTransactions({ source, environment, transactionIds }, options) {
    return transactionIds.length
      ? storePurchaseLedger.queryAll({ filters: { source, environment, transactionIds } }, options)
      : Promise.resolve([]);
  }

  /**
   * One source and environment's net units per store product in a period, as Apple's report counts them: rows
   * purchased in it less rows refunded in it. Two grouped counts, whatever the period's size.
   */
  async function unitsInPeriod({ source, environment, from, before }, options) {
    const measures = { units: { count: "*" } };
    const groupBy = ["storeProductId"];
    const sold = await storePurchaseLedger.aggregate({ measures, groupBy, filters: { source, environment, purchasedFrom: from, purchasedBefore: before } }, options);
    const returned = await storePurchaseLedger.aggregate({ measures, groupBy, filters: { source, environment, refundedFrom: from, refundedBefore: before } }, options);
    const units = new Map(sold.map((row) => [row.storeProductId, Number(row.units)]));
    for (const row of returned) units.set(row.storeProductId, (units.get(row.storeProductId) || 0) - Number(row.units));
    return [...units].map(([storeProductId, count]) => ({ storeProductId, units: count }));
  }

  /**
   * Marks a product's rows purchased in the period reconciled with `changes`; those refunded in the same period kept
   * no proceeds. Answers how many rows it marked.
   */
  async function markReconciled({ source, environment, from, before }, storeProductId, changes, options) {
    const filters = { source, environment, storeProductId, purchasedFrom: from, purchasedBefore: before };
    const marked = await storePurchaseLedger.patchWhere(filters, changes, { ...options, returning: "count" });
    await storePurchaseLedger.patchWhere({ ...filters, refundedFrom: from, refundedBefore: before }, { reportProceedsMilli: 0 }, options);
    return Number(marked);
  }

  function createIntent(intent, options) {
    return storePurchaseIntents.create(intent, options);
  }

  async function findIntent(token, options) {
    const [intent] = token ? await storePurchaseIntents.queryAll({ filters: { token } }, options) : [];
    return intent || null;
  }

  return Object.freeze({
    recordOnce,
    read,
    update,
    updateMany,
    findByPurchaseToken,
    findTransactions,
    unitsInPeriod,
    markReconciled,
    createIntent,
    findIntent
  });
}

export { createStoreLedger };
