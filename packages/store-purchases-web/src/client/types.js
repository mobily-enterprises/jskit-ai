// The types of store-purchases-web's `client.store-purchases` capability.

/** @typedef {ReturnType<typeof import("./StorePurchasesClientProvider.js").createStorePurchasesClient>} StorePurchasesClient */

/** @typedef {{ id: string, kind: "subscription" | "consumable" | "nonConsumable", appStoreProductId: string, playProductId: string }} StoreProduct */

/** @typedef {{ productId: string, title: string, price: string, currency: string }} StoreOffer */

/** @typedef {{ platform: "ios" | "android", transactionId: string, storeProductId: string, signedTransaction: string, purchaseToken: string }} StoreTransaction */

/**
 * The part of @capgo/native-purchases store-purchases-web calls.
 * @typedef {object} NativePurchasesPlugin
 * @property {(options: { autoFinishTransactions: boolean }) => Promise<void>} configure
 * @property {(options: { productIdentifiers: string[], productType: string }) => Promise<{ products: Array<Record<string, any>> }>} getProducts
 * @property {(options: Record<string, unknown>) => Promise<Record<string, any>>} purchaseProduct
 * @property {(options: { transactionId: string }) => Promise<void>} finishTransaction
 * @property {() => Promise<void>} restorePurchases
 * @property {(options: object) => Promise<{ purchases: Array<Record<string, any>> }>} getPurchases
 * @property {(event: string, listener: (value: any) => void) => Promise<{ remove: () => Promise<void> }>} addListener
 */

/**
 * The part of the optional `client.mobile` capability store-purchases-web uses.
 * @typedef {object} StorePurchasesMobile
 * @property {{ native: boolean, platform: "web" | "ios" | "android" }} appShell
 * @property {<T>(name: string) => T | null} nativePlugin
 */

export {};
