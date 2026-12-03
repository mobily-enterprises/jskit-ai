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

test("a store sheet that fails or is closed, a failed restore and prices that don't load say so in the person's words", async () => {
  const plugin = {
    ...fakeNativePurchases({}),
    async getProducts() { throw new Error("BillingClient: SERVICE_UNAVAILABLE"); },
    async purchaseProduct() { throw new Error("USER_CANCELED (code 1)"); },
    async restorePurchases() { throw new Error("SKErrorDomain error 0."); }
  };
  const device = createStoreDevice({ plugin, platform: "android" });
  await assert.rejects(device.offers(PRODUCTS), { message: "The store's prices didn't load. Check the connection, then try again." });
  await assert.rejects(device.purchase(PRODUCTS[0], "token"), { message: "The store didn't finish the purchase. Try again." });
  await assert.rejects(device.restore(), { message: "The store didn't restore your purchases. Check the connection, then try again." });
});
