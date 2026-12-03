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

  /** Every row of one source and environment purchased in a period, a page at a time. */
  function pagesInPeriod({ source, environment, from, before }, options) {
    return storePurchaseLedger.queryPages({ filters: { source, environment, purchasedFrom: from, purchasedBefore: before }, sort: ["purchasedAt"] }, options);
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
    pagesInPeriod,
    createIntent,
    findIntent
  });
}

export { createStoreLedger };
