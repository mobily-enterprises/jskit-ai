// The types of the `store-purchases.core` capability and the `store-purchases.billing` slot.

/** @typedef {ReturnType<typeof import("./storePurchases.js").createStorePurchases>} StorePurchases */

/**
 * What the application provides as `store-purchases.billing`: its payments-core service and validated configuration,
 * its store products (`extensions.storePurchases`), the merchant scope of each payment environment, and the same
 * `authorize(actor, { subjectId, action })` its web checkout uses.
 * @typedef {object} StorePurchasesBilling
 * @property {ReturnType<typeof import("@jskit-ai/payments-core/server").createPaymentService>} payments
 * @property {{ plans: Record<string, { renewalCredits?: number }> }} configuration
 * @property {{ version?: number, products?: Record<string, unknown> }} products
 * @property {(environment: "sandbox" | "live") => Record<string, string>} merchantScope The scope without subjectId.
 * @property {(actor: unknown, request: { subjectId: string, action: string }) => boolean | Promise<boolean>} authorize
 */

/**
 * The App Store and Google Play clients, each null when not configured: `store-purchases.stores`, by default built
 * from the STORE_* settings.
 * @typedef {{ apple: ReturnType<typeof import("./apple/appleStore.js").createAppleStore> | null, google: ReturnType<typeof import("./google/playStore.js").createPlayStore> | null }} StoreClients
 */

export {};
