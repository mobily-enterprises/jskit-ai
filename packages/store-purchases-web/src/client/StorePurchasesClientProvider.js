import { defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { getHttpWebClient } from "@jskit-ai/http-web/client";
import { NATIVE_PURCHASES, NO_STORE_DEVICE, createStoreDevice } from "./native/storeDevice.js";
import { createStorePurchase } from "./purchase.js";

/**
 * The page's store purchases: products with the store's own prices, buying, restoring, and the store's own
 * transactions (renewals, approvals) confirmed as they arrive. On the web every call answers that purchases are made
 * in the app; the web pays through payments-web.
 * @param {{ mobile: import("./types.js").StorePurchasesMobile | null, logger: import("@jskit-ai/kernel/client/types").ClientLogger }} options
 */
function createStorePurchasesClient({ mobile, logger }) {
  const device = mobile?.appShell?.native === true
    ? createStoreDevice({ plugin: mobile.nativePlugin(NATIVE_PURCHASES), platform: mobile.appShell.platform })
    : NO_STORE_DEVICE;
  const purchases = createStorePurchase({ device, request: (path, options) => getHttpWebClient().request(path, options) });
  let stopListening = () => {};

  /** The products for sale with the store's title and price in the person's country. */
  async function offers() {
    return device.offers(await purchases.products());
  }

  function start() {
    stopListening = device.onTransaction((transaction) => {
      purchases.confirm(transaction).catch((error) => {
        logger.warn({ error: String(error?.message || error) }, "A store transaction could not be confirmed; restoring confirms it again.");
      });
    });
  }

  function stop() {
    stopListening();
  }

  return Object.freeze({
    available: device.available,
    offers,
    buy: purchases.buy,
    restore: purchases.restore,
    start,
    stop
  });
}

const StorePurchasesClientProvider = defineProvider({
  id: "store-purchases.web.client",
  requires: {
    logger: "client.logger"
  },
  optional: {
    mobile: "client.mobile"
  },
  provides: {
    storePurchases: "client.store-purchases"
  },
  /**
   * @param {object} capabilities
   * @param {import("@jskit-ai/kernel/client/types").ClientLogger} capabilities.logger
   * @param {import("./types.js").StorePurchasesMobile | null} capabilities.mobile
   */
  setup({ logger, mobile }) {
    return { storePurchases: createStorePurchasesClient({ mobile, logger }) };
  },
  /** @param {unknown} _capabilities @param {{ outputs: { storePurchases: import("./types.js").StorePurchasesClient } }} lifecycle */
  boot(_capabilities, { outputs }) {
    outputs.storePurchases.start();
  },
  /** @param {unknown} _capabilities @param {{ outputs: { storePurchases: import("./types.js").StorePurchasesClient } }} lifecycle */
  shutdown(_capabilities, { outputs }) {
    outputs.storePurchases.stop();
  }
});

export { StorePurchasesClientProvider, createStorePurchasesClient };
