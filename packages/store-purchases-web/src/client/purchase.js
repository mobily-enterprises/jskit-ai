// A store purchase from start to grant: the server's intent, the store's purchase with it, the server's confirmation,
// and only then the transaction finished on the phone. Restoring and the store's own transactions confirm the same way.

const PATHS = Object.freeze({
  PRODUCTS: "/api/store-purchases/products",
  INTENTS: "/api/store-purchases/intents",
  APPLE: "/api/store-purchases/apple/transactions",
  GOOGLE: "/api/store-purchases/google/purchases"
});

/**
 * @param {object} options
 * @param {import("./native/storeDevice.js").StoreDevice} options.device
 * @param {(path: string, options?: object) => Promise<any>} options.request The page's HTTP client's request.
 */
function createStorePurchase({ device, request }) {
  let catalogue = null;

  /** The products for sale, read once from the server; a read that failed (offline) is asked for again next time. */
  async function products() {
    catalogue ??= request(PATHS.PRODUCTS, { method: "GET" }).catch((error) => {
      catalogue = null;
      throw error;
    });
    return catalogue;
  }

  /** The server's confirmation of one transaction; the phone finishes it once it is granted. */
  async function confirm(transaction) {
    const answer = transaction.platform === "ios"
      ? await request(PATHS.APPLE, { method: "POST", body: { signedTransaction: transaction.signedTransaction } })
      : await request(PATHS.GOOGLE, { method: "POST", body: { productId: transaction.storeProductId, purchaseToken: transaction.purchaseToken } });
    if (answer.finish) await device.finish(transaction.transactionId);
    return answer;
  }

  /**
   * Buys a product for an account the signed-in person may buy for (`subjectId`, by the web checkout's rule). Answers
   * the server's confirmation, or `{ status: "cancelled" }` when the person closed the store's sheet, which a screen
   * need not mention.
   * @param {{ productId: string, subjectId: string }} input
   */
  async function buy({ productId, subjectId }) {
    const product = (await products()).find((item) => item.id === productId);
    const intent = await request(PATHS.INTENTS, { method: "POST", body: { productId, subjectId } });
    const transaction = await device.purchase(product, intent.appAccountToken);
    return transaction ? confirm(transaction) : Object.freeze({ status: "cancelled" });
  }

  /** Restores the person's purchases: each confirmed again, which grants nothing twice. */
  async function restore() {
    const results = [];
    for (const transaction of await device.restore()) results.push(await confirm(transaction));
    return Object.freeze(results);
  }

  return Object.freeze({
    products,
    buy,
    restore,
    confirm
  });
}

export { createStorePurchase };
