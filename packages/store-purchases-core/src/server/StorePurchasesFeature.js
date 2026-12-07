import { defineFeature } from "@jskit-ai/kernel/server/features";
import { appEnvironment } from "@jskit-ai/kernel/shared/support/appEnvironment";
import { storeIntentResource, storeLedgerResource } from "../shared/storeResources.js";
import { validateStoreProducts } from "../shared/storeProducts.js";
import { createAppleStore } from "./apple/appleStore.js";
import { createPlayStore } from "./google/playStore.js";
import { createStoreLedger } from "./ledger.js";
import { createStorePurchases } from "./storePurchases.js";
import { createStorePurchasesActions } from "./storePurchasesActions.js";
import { registerStoreNotificationRoutes, registerStorePurchaseRoutes } from "./storePurchasesRoutes.js";
import { readStoreSettings } from "./storeSettings.js";

/**
 * The App Store and Play clients the STORE_* settings turn on: the named default of `store-purchases.stores`.
 * @param {ReturnType<typeof readStoreSettings>} settings
 * @param {string} appEnv
 * @returns {import("./types.js").StoreClients}
 */
function storesFromSettings(settings, appEnv) {
  return {
    apple: settings.apple ? createAppleStore({ settings: settings.apple, onlineChecks: appEnv === "production" }) : null,
    google: settings.google ? createPlayStore({ settings: settings.google, fetchImpl: globalThis.fetch, now: () => Date.now() }) : null
  };
}

const StorePurchasesFeature = defineFeature({
  id: "store-purchases.core",
  domain: "store-purchases",
  owns: [storeIntentResource, storeLedgerResource],
  systemScope: "record and grant every store purchase, and take back the refunded ones, for whichever account it credits",
  requires: {
    billing: "store-purchases.billing",
    env: "runtime.env",
    events: "runtime.events",
    http: "runtime.http",
    logger: "runtime.logger"
  },
  optional: {
    stores: "store-purchases.stores"
  },
  provides: {
    storePurchases: "store-purchases.core"
  },
  /**
   * @param {object} capabilities
   * @param {import("./types.js").StorePurchasesBilling} capabilities.billing
   * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} capabilities.env
   * @param {import("@jskit-ai/kernel/server/types").RuntimeEvents} capabilities.events
   * @param {import("@jskit-ai/kernel/server/types").RuntimeHttp} capabilities.http
   * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} capabilities.logger
   * @param {{ storePurchaseIntents: import("@jskit-ai/resource-runtime/server/types").ResourceHandle, storePurchaseLedger: import("@jskit-ai/resource-runtime/server/types").ResourceHandle }} capabilities.resources
   * @param {(reason: string) => object} capabilities.systemContext
   * @param {import("./types.js").StoreClients | null} capabilities.stores The App Store and Play clients; by default
   *   built from the STORE_* settings.
   */
  setup({ billing, env, events, http, logger, resources, systemContext, stores }) {
    const appEnv = appEnvironment(env);
    const { apple, google } = stores ?? storesFromSettings(readStoreSettings(env), appEnv);
    const storePurchases = createStorePurchases({
      ledger: createStoreLedger({ storePurchaseLedger: resources.storePurchaseLedger, storePurchaseIntents: resources.storePurchaseIntents }),
      catalogue: validateStoreProducts(billing.products, billing.configuration),
      billing,
      apple,
      google,
      appEnv,
      events,
      logger,
      systemOptions: Object.freeze({ context: systemContext("record, grant and take back store purchases for the account each one credits") }),
      now: () => Date.now()
    });
    registerStorePurchaseRoutes(http.router);
    registerStoreNotificationRoutes(http.router, { storePurchases });
    return { storePurchases };
  },
  actions({ storePurchases }) {
    return createStorePurchasesActions({ storePurchases });
  }
});

export { StorePurchasesFeature };
