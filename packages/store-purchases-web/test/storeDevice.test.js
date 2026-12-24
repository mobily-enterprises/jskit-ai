import assert from "node:assert/strict";
import test from "node:test";
import { createStoreDevice } from "../src/client/native/storeDevice.js";
import { createStorePurchase } from "../src/client/purchase.js";

const PRODUCTS = [
  { id: "credits-100", kind: "consumable", appStoreProductId: "com.example.credits100", playProductId: "credits_100" },
  { id: "pro-monthly", kind: "subscription", appStoreProductId: "com.example.pro.monthly", playProductId: "pro_monthly" }
];

/** @capgo/native-purchases as the bridge gives it, recording each call. */
function fakeNativePurchases(transaction) {
  const calls = [];
  const listeners = new Map();
  return {
    calls,
    listeners,
    async configure(options) { calls.push(["configure", options]); },
    async getProducts({ productIdentifiers, productType }) {
      calls.push(["getProducts", productType, productIdentifiers]);
      return { products: productIdentifiers.map((identifier) => ({ identifier, title: `Title ${identifier}`, priceString: "€4.99", currencyCode: "EUR" })) };
    },
    async purchaseProduct(options) { calls.push(["purchaseProduct", options]); return transaction; },
    async finishTransaction(options) { calls.push(["finishTransaction", options.transactionId]); },
    async restorePurchases() { calls.push(["restorePurchases"]); },
    async getPurchases() { return { purchases: [transaction] }; },
    async addListener(event, listener) {
      listeners.set(event, listener);
      return { remove: async () => listeners.delete(event) };
    }
  };
}

/** The server as the device sees it: products, intents, confirmations; records each request. */
function fakeServer(answer = { status: "granted", finish: true }) {
  const sent = [];
  return {
    sent,
    request: async (path, options) => {
      sent.push([options.method, path, options.body]);
      if (path === "/api/store-purchases/products") return PRODUCTS;
      if (path === "/api/store-purchases/intents") return { appAccountToken: "11111111-1111-4111-8111-111111111111" };
      return answer;
    }
  };
}

test("on iOS a purchase carries the server's intent, sends the signed transaction, and is finished only after the grant", async () => {
  const plugin = fakeNativePurchases({ transactionId: "2000000000000001", productIdentifier: "com.example.credits100", jwsRepresentation: "eyJ.signed.jws" });
  const device = createStoreDevice({ plugin, platform: "ios" });
  const server = fakeServer();
  const result = await createStorePurchase({ device, request: server.request }).buy({ productId: "credits-100", subjectId: "own-1" });
  assert.equal(result.status, "granted");
  assert.deepEqual(plugin.calls.find(([name]) => name === "purchaseProduct")[1], {
    productIdentifier: "com.example.credits100", productType: "inapp", appAccountToken: "11111111-1111-4111-8111-111111111111", isConsumable: false, autoAcknowledgePurchases: false
  });
  assert.deepEqual(server.sent.slice(1), [
    ["POST", "/api/store-purchases/intents", { productId: "credits-100", subjectId: "own-1" }],
    ["POST", "/api/store-purchases/apple/transactions", { signedTransaction: "eyJ.signed.jws" }]
  ]);
  assert.deepEqual(plugin.calls.at(-1), ["finishTransaction", "2000000000000001"]);
});

test("on Android the purchase token goes to the server, which acknowledges it; nothing is finished before a grant", async () => {
  const plugin = fakeNativePurchases({ transactionId: "GPA.1", productIdentifier: "pro_monthly", purchaseToken: "play-token" });
  const device = createStoreDevice({ plugin, platform: "android" });
  const server = fakeServer({ status: "unattributed" });
  await createStorePurchase({ device, request: server.request }).buy({ productId: "pro-monthly", subjectId: "team" });
  assert.equal(plugin.calls.find(([name]) => name === "purchaseProduct")[1].productType, "subs");
  assert.deepEqual(server.sent.at(-1), ["POST", "/api/store-purchases/google/purchases", { productId: "pro_monthly", purchaseToken: "play-token" }]);
  assert.ok(!plugin.calls.some(([name]) => name === "finishTransaction"));
});

test("offers show the store's own prices; restoring confirms each purchase again", async () => {
  const plugin = fakeNativePurchases({ transactionId: "7", productIdentifier: "com.example.credits100", jwsRepresentation: "jws-7" });
  const device = createStoreDevice({ plugin, platform: "ios" });
  const offers = await device.offers(PRODUCTS);
  assert.deepEqual(offers.map((offer) => [offer.productId, offer.price]), [["credits-100", "€4.99"], ["pro-monthly", "€4.99"]]);
  const server = fakeServer();
  const restored = await createStorePurchase({ device, request: server.request }).restore();
  assert.equal(restored.length, 1);
  assert.deepEqual(server.sent.at(-1), ["POST", "/api/store-purchases/apple/transactions", { signedTransaction: "jws-7" }]);
  assert.equal(createStoreDevice({ plugin: null, platform: "ios" }).available, false);
});

test("a store sheet that fails, a failed restore and prices that don't load say so in the person's words", async () => {
  const plugin = {
    ...fakeNativePurchases({}),
    async getProducts() { throw new Error("BillingClient: SERVICE_UNAVAILABLE"); },
    async purchaseProduct() { throw Object.assign(new Error("Item unavailable"), { code: "ITEM_UNAVAILABLE" }); },
    async restorePurchases() { throw new Error("SKErrorDomain error 0."); }
  };
  const device = createStoreDevice({ plugin, platform: "android" });
  await assert.rejects(device.offers(PRODUCTS), { message: "The store's prices didn't load. Check the connection, then try again." });
  await assert.rejects(device.purchase(PRODUCTS[0], "token"), { message: "The store didn't finish the purchase. Try again." });
  await assert.rejects(device.restore(), { message: "The store didn't restore your purchases. Check the connection, then try again." });
});

test("a purchase the person cancels in the store's sheet answers cancelled, on iOS and Android, and confirms nothing", async () => {
  // @capgo/native-purchases rejects a cancel with "User cancelled" on iOS and the code USER_CANCELED on Android.
  for (const [platform, cancelled] of [["ios", new Error("User cancelled")], ["android", Object.assign(new Error("Purchase is not purchased"), { code: "USER_CANCELED" })]]) {
    const plugin = { ...fakeNativePurchases({}), async purchaseProduct() { throw cancelled; } };
    const server = fakeServer();
    const result = await createStorePurchase({ device: createStoreDevice({ plugin, platform }), request: server.request }).buy({ productId: "credits-100", subjectId: "own-1" });
    assert.deepEqual(result, { status: "cancelled" });
    assert.deepEqual(server.sent.map(([, path]) => path), ["/api/store-purchases/products", "/api/store-purchases/intents"], "nothing to confirm");
  }
});

test("products that failed to load are asked for again on the next try, and kept once they load", async () => {
  let offline = true;
  const sent = [];
  const request = async (path) => {
    sent.push(path);
    if (offline) throw new Error("Failed to fetch");
    return PRODUCTS;
  };
  const purchases = createStorePurchase({ device: {}, request });
  await assert.rejects(purchases.products(), /Failed to fetch/u);
  offline = false;
  assert.deepEqual(await purchases.products(), PRODUCTS);
  await purchases.products();
  assert.equal(sent.length, 2, "the failure is not kept; the products are");
});

test("a restore confirms and finishes every purchase even when the server refuses one, then says the refusal", async () => {
  const plugin = {
    ...fakeNativePurchases({}),
    async getPurchases() {
      return { purchases: [
        { transactionId: "1", productIdentifier: "com.example.revoked", jwsRepresentation: "jws-refused" },
        { transactionId: "2", productIdentifier: "com.example.credits100", jwsRepresentation: "jws-granted" }
      ] };
    }
  };
  const sent = [];
  const refused = Object.assign(new Error("This product is not for sale."), { status: 404 });
  const request = async (path, options) => {
    sent.push(options.body?.signedTransaction);
    if (options.body?.signedTransaction === "jws-refused") throw refused;
    return { status: "granted", finish: true };
  };
  const purchases = createStorePurchase({ device: createStoreDevice({ plugin, platform: "ios" }), request });
  await assert.rejects(purchases.restore(), (error) => error === refused);
  assert.deepEqual(sent, ["jws-refused", "jws-granted"], "the second purchase is still confirmed");
  assert.deepEqual(plugin.calls.filter(([name]) => name === "finishTransaction"), [["finishTransaction", "2"]]);
});

test("buying a product that isn't in the catalogue, or has no store id for the phone, is refused before any intent", async () => {
  const products = [...PRODUCTS, { id: "web-only", kind: "consumable", appStoreProductId: "", playProductId: "web_only" }];
  for (const productId of ["nope", "web-only"]) {
    const plugin = fakeNativePurchases({});
    const sent = [];
    const request = async (path) => {
      sent.push(path);
      if (path === "/api/store-purchases/products") return products;
      return { appAccountToken: "11111111-1111-4111-8111-111111111111" };
    };
    const purchases = createStorePurchase({ device: createStoreDevice({ plugin, platform: "ios" }), request });
    await assert.rejects(purchases.buy({ productId, subjectId: "own-1" }), { message: "This product can't be bought in the app." });
    assert.deepEqual(sent, ["/api/store-purchases/products"], `no intent for ${productId}`);
    assert.ok(!plugin.calls.some(([name]) => name === "purchaseProduct"));
  }
});
