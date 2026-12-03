import { appleTransactionInput, createIntentInput, googlePurchaseInput, productsInput, reconcileInput } from "./inputSchemas.js";

const ACTION_CREATE_INTENT = "storePurchases.intents.create";
const ACTION_CONFIRM_APPLE = "storePurchases.apple.confirm";
const ACTION_CONFIRM_GOOGLE = "storePurchases.google.confirm";
const ACTION_RECONCILE = "storePurchases.reconcile";
const ACTION_LIST_PRODUCTS = "storePurchases.products.list";

// The signed-in person's own purchases, from the app.
const STORE_COMMAND = Object.freeze({
  version: 1,
  kind: "command",
  channels: ["api", "internal"],
  surfaces: ["*"],
  permission: Object.freeze({ require: "authenticated" })
});

/** @param {{ storePurchases: import("./types.js").StorePurchases }} dependencies */
function createStorePurchasesActions({ storePurchases }) {
  return Object.freeze([
    Object.freeze({
      ...STORE_COMMAND,
      kind: "query",
      id: ACTION_LIST_PRODUCTS,
      input: productsInput,
      execute: () => storePurchases.listProducts()
    }),
    Object.freeze({
      ...STORE_COMMAND,
      id: ACTION_CREATE_INTENT,
      input: createIntentInput,
      execute: (input, context) => storePurchases.createIntent(input, { context })
    }),
    Object.freeze({
      ...STORE_COMMAND,
      id: ACTION_CONFIRM_APPLE,
      input: appleTransactionInput,
      execute: (input) => storePurchases.confirmAppleTransaction(input)
    }),
    Object.freeze({
      ...STORE_COMMAND,
      id: ACTION_CONFIRM_GOOGLE,
      input: googlePurchaseInput,
      execute: (input) => storePurchases.confirmGooglePurchase(input)
    }),
    Object.freeze({
      ...STORE_COMMAND,
      id: ACTION_RECONCILE,
      input: reconcileInput,
      execute: (input, context) => storePurchases.reconcileReport(input, { context })
    })
  ]);
}

export { ACTION_CONFIRM_APPLE, ACTION_CONFIRM_GOOGLE, ACTION_CREATE_INTENT, ACTION_LIST_PRODUCTS, ACTION_RECONCILE, createStorePurchasesActions };
