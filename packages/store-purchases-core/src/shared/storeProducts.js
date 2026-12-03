// The products an application sells through the App Store and Google Play: `extensions.storePurchases` in its
// integrations.json. Each grants exactly what its web counterpart grants, declared once, never derived from a price:
// a `payments-core` plan (`{ plan }`) or a number of credits (`{ credits }`).

const STORE_PRODUCT_KINDS = Object.freeze(["subscription", "consumable", "nonConsumable"]);
const STORE_SOURCES = Object.freeze(["app_store", "google_play"]);

function problem(productId, message) {
  return new Error(`Store product "${productId}": ${message}`);
}

/**
 * The application's store products, checked against its payment plans. A product without a grant, or with a plan
 * `payments-core` doesn't know, stops startup, naming the product.
 * @param {{ version?: number, products?: Record<string, any> }} document `extensions.storePurchases`.
 * @param {{ plans: Record<string, unknown> }} paymentConfiguration `validatePaymentConfiguration(document)`.
 */
function validateStoreProducts(document, paymentConfiguration) {
  const products = document?.products && typeof document.products === "object" ? document.products : {};
  const checked = {};
  for (const [id, product] of Object.entries(products)) {
    if (!STORE_PRODUCT_KINDS.includes(product?.kind)) throw problem(id, `kind must be one of ${STORE_PRODUCT_KINDS.join(", ")}.`);
    if (!product.appStoreProductId && !product.playProductId) throw problem(id, "name its appStoreProductId, its playProductId or both.");
    const grant = product.grant || {};
    const credits = grant.credits;
    if (grant.plan !== undefined && !Object.hasOwn(paymentConfiguration.plans, grant.plan)) {
      throw problem(id, `grants plan "${grant.plan}", which extensions.payments does not declare.`);
    }
    if (grant.plan === undefined && !(Number.isSafeInteger(credits) && credits > 0)) {
      throw problem(id, "needs a grant: { plan } or { credits } (a positive whole number).");
    }
    if (product.kind === "subscription" && grant.plan === undefined) throw problem(id, "is a subscription, so it grants a plan.");
    if (product.kind === "consumable" && grant.plan !== undefined) throw problem(id, "is consumable, so it grants credits.");
    const commission = {};
    for (const source of STORE_SOURCES) {
      const rate = product.commission?.[source] ?? 0.3;
      if (typeof rate !== "number" || rate < 0 || rate > 1) throw problem(id, `commission.${source} must be a rate from 0 to 1.`);
      commission[source] = rate;
    }
    checked[id] = Object.freeze({
      id,
      kind: product.kind,
      appStoreProductId: String(product.appStoreProductId || ""),
      playProductId: String(product.playProductId || ""),
      grant: Object.freeze(grant.plan !== undefined ? { plan: grant.plan } : { credits }),
      commission: Object.freeze(commission)
    });
  }
  const byStore = new Map(Object.values(checked).flatMap((product) => [
    ...(product.appStoreProductId ? [[`app_store:${product.appStoreProductId}`, product]] : []),
    ...(product.playProductId ? [[`google_play:${product.playProductId}`, product]] : [])
  ]));
  return Object.freeze({
    products: Object.freeze(checked),
    /** The product an App Store or Play product id names, or null. */
    byStoreId: (source, storeProductId) => byStore.get(`${source}:${storeProductId}`) || null
  });
}

export { STORE_PRODUCT_KINDS, STORE_SOURCES, validateStoreProducts };
