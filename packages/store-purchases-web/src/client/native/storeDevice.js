import { createTextError } from "../i18n.js";

// The `storePurchases.device` interface: the phone's own store, StoreKit 2 on iOS and Play Billing on Android, through
// @capgo/native-purchases, which JSKIT reaches through Capacitor's bridge as "NativePurchases". It only collects:
// the signed transaction (iOS) or the purchase token (Android) goes to the server, which decides and grants. The
// server acknowledges Play purchases, so the device never does; the app finishes an iOS transaction once the server
// has granted it.

const NATIVE_PURCHASES = "NativePurchases";

/**
 * @typedef {object} StoreDevice
 * @property {boolean} available
 * @property {"ios" | "android" | "web"} platform
 * @property {(products: ReadonlyArray<import("../types.js").StoreProduct>) => Promise<ReadonlyArray<import("../types.js").StoreOffer>>} offers
 * @property {(product: import("../types.js").StoreProduct, accountToken: string) => Promise<import("../types.js").StoreTransaction | null>} purchase null when the person closed the store's sheet
 * @property {(transactionId: string) => Promise<void>} finish
 * @property {() => Promise<ReadonlyArray<import("../types.js").StoreTransaction>>} restore
 * @property {(handler: (transaction: import("../types.js").StoreTransaction) => void) => () => void} onTransaction
 */

/** @type {StoreDevice} */
const NO_STORE_DEVICE = Object.freeze({
  available: false,
  platform: "web",
  offers: async () => Object.freeze([]),
  purchase: async () => {
    throw createTextError("jskit.storePurchases.device.unavailable");
  },
  finish: async () => {},
  restore: async () => Object.freeze([]),
  onTransaction: () => () => {}
});

/**
 * @param {object} options
 * @param {import("../types.js").NativePurchasesPlugin | null} options.plugin null on the web and when the app has not installed it.
 * @param {"ios" | "android"} options.platform
 */
function createStoreDevice({ plugin, platform }) {
  if (plugin === null) return NO_STORE_DEVICE;
  const storeIdOf = (product) => (platform === "ios" ? product.appStoreProductId : product.playProductId);
  const typeOf = (product) => (product.kind === "subscription" ? "subs" : "inapp");

  /**
   * A store call whose failure the person reads in their own words: a sheet they closed or a store that didn't answer
   * rejects with the plugin's own text, which never reaches the screen.
   * @template T
   * @param {() => Promise<T>} call
   * @param {string} key The message for its failure.
   */
  async function storeCall(call, key) {
    try {
      return await call();
    } catch {
      throw createTextError(key);
    }
  }

  /** What the server confirms: the signed transaction on iOS, the purchase token on Android. */
  function transactionOf(transaction) {
    return Object.freeze({
      platform,
      transactionId: String(transaction.transactionId || ""),
      storeProductId: String(transaction.productIdentifier || ""),
      signedTransaction: platform === "ios" ? String(transaction.jwsRepresentation || "") : "",
      purchaseToken: platform === "android" ? String(transaction.purchaseToken || "") : ""
    });
  }

  /** The products' prices and titles as the store shows them in the person's country. */
  async function offers(products) {
    const found = [];
    for (const kind of ["inapp", "subs"]) {
      const wanted = products.filter((product) => typeOf(product) === kind && storeIdOf(product));
      if (!wanted.length) continue;
      const { products: details } = await storeCall(
        () => plugin.getProducts({ productIdentifiers: wanted.map(storeIdOf), productType: kind }),
        "jskit.storePurchases.device.offersFailed"
      );
      for (const detail of details) {
        const product = wanted.find((item) => storeIdOf(item) === detail.identifier || storeIdOf(item) === detail.planIdentifier);
        if (product) found.push(Object.freeze({ productId: product.id, title: String(detail.title || ""), price: String(detail.priceString || ""), currency: String(detail.currencyCode || "") }));
      }
    }
    return Object.freeze(found);
  }

  /**
   * Buys a product with the server's intent as the account token; answers what the server confirms, or null when the
   * person closed the store's sheet: @capgo/native-purchases rejects that with "User cancelled" on iOS and the code
   * USER_CANCELED on Android.
   */
  async function purchase(product, accountToken) {
    let cancelled = false;
    const transaction = await storeCall(async () => {
      await plugin.configure({ autoFinishTransactions: false });
      return plugin.purchaseProduct({
        productIdentifier: storeIdOf(product),
        productType: typeOf(product),
        appAccountToken: accountToken,
        isConsumable: false,
        autoAcknowledgePurchases: false
      }).catch((error) => {
        if (error?.code !== "USER_CANCELED" && error?.message !== "User cancelled") throw error;
        cancelled = true;
        return null;
      });
    }, "jskit.storePurchases.device.purchaseUnfinished");
    return cancelled ? null : transactionOf(transaction);
  }

  /** Finishes an iOS transaction once the server granted it; Android's the server acknowledged itself. */
  async function finish(transactionId) {
    if (platform === "ios" && transactionId) await plugin.finishTransaction({ transactionId });
  }

  /** Asks the store again for the person's purchases, then answers each one, for the server to confirm. */
  async function restore() {
    const { purchases } = await storeCall(async () => {
      await plugin.restorePurchases();
      return plugin.getPurchases({});
    }, "jskit.storePurchases.device.restoreFailed");
    return Object.freeze(purchases.map(transactionOf));
  }

  /** Transactions the store delivers on its own (a renewal, an Ask to Buy approval, a purchase finished elsewhere). */
  function onTransaction(handler) {
    const listener = Promise.resolve(plugin.addListener("transactionUpdated", (transaction) => handler(transactionOf(transaction))));
    return () => {
      void listener.then((handle) => handle.remove());
    };
  }

  return Object.freeze({
    available: true,
    platform,
    offers,
    purchase,
    finish,
    restore,
    onTransaction
  });
}

export { NATIVE_PURCHASES, NO_STORE_DEVICE, createStoreDevice };
