import assert from "node:assert/strict";
import test from "node:test";
import { createTestAppStore, createTestPlayStore } from "./support/fakeStores.js";
import { as, startStore } from "./support/storeHarness.js";

function replyDouble() {
  return {
    statusCode: null,
    payload: undefined,
    code(value) {
      this.statusCode = value;
      return this;
    },
    send(value) {
      this.payload = value;
      return this;
    }
  };
}

test("the app's routes need a signed-in person and run their actions; the stores' notification routes are public without CSRF", async (t) => {
  const { routes } = await startStore(t);
  const summary = routes.map((route) => [route.method, route.path, route.auth, route.actionId || "", route.csrfProtection ?? true, route.config?.credentials || ""]);
  assert.deepEqual(summary, [
    ["GET", "/api/store-purchases/products", "required", "storePurchases.products.list", true, ""],
    ["POST", "/api/store-purchases/intents", "required", "storePurchases.intents.create", true, ""],
    ["POST", "/api/store-purchases/apple/transactions", "required", "storePurchases.apple.confirm", true, ""],
    ["POST", "/api/store-purchases/google/purchases", "required", "storePurchases.google.confirm", true, ""],
    ["POST", "/api/store-purchases/reconcile", "required", "storePurchases.reconcile", true, "bearer"],
    ["POST", "/api/store-purchases/apple", "public", "", false, ""],
    ["POST", "/api/store-purchases/google", "public", "", false, ""]
  ]);

  const intents = routes.find((route) => route.path === "/api/store-purchases/intents");
  const calls = [];
  const reply = replyDouble();
  await intents.handler({ input: { body: { productId: "credits-100", subjectId: "own-1" } }, executeAction: async (call) => {
    calls.push(call);
    return { intentId: "i-1" };
  } }, reply);
  assert.deepEqual(calls, [{ actionId: "storePurchases.intents.create", input: { productId: "credits-100", subjectId: "own-1" } }]);
  assert.deepEqual([reply.statusCode, reply.payload], [200, { intentId: "i-1" }]);
});

test("the Google notification route answers 401 with its code when the push token does not check, and 200 once it does", async (t) => {
  const play = createTestPlayStore();
  const { routes, storePurchases, balance } = await startStore(t, { stores: { apple: null, google: play.store } });
  const intent = await storePurchases.createIntent({ productId: "credits-100", subjectId: "own-1" }, as(1));
  play.record("token-1", { orderId: "GPA.1", purchaseState: 0, purchaseTimeMillis: String(Date.now()), purchaseType: 0, obfuscatedExternalAccountId: intent.obfuscatedAccountId });
  const route = routes.find((entry) => entry.path === "/api/store-purchases/google");
  const body = play.push({ oneTimeProductNotification: { purchaseToken: "token-1", sku: "credits_100" } });

  const refused = replyDouble();
  await route.handler({ headers: { authorization: "Bearer forged" }, body }, refused);
  assert.deepEqual([refused.statusCode, refused.payload], [401, { code: "storePurchases.notification.unverified" }]);
  assert.equal(await balance("own-1"), 0);

  const accepted = replyDouble();
  await route.handler({ headers: { authorization: "Bearer valid-push-token" }, body }, accepted);
  assert.deepEqual([accepted.statusCode, accepted.payload], [200, { ok: true }]);
  assert.equal(await balance("own-1"), 100);
});

test("the Apple notification route hands the signed payload to the service and answers 200", async (t) => {
  const apple = createTestAppStore();
  const { routes, storePurchases, balance } = await startStore(t, { stores: { apple: apple.store, google: null } });
  const intent = await storePurchases.createIntent({ productId: "credits-100", subjectId: "own-1" }, as(1));
  const route = routes.find((entry) => entry.path === "/api/store-purchases/apple");
  const reply = replyDouble();
  await route.handler({ body: { signedPayload: apple.notify("ONE_TIME_CHARGE", { transactionId: "70", originalTransactionId: "70", appAccountToken: intent.appAccountToken }) } }, reply);
  assert.deepEqual([reply.statusCode, reply.payload], [200, { ok: true }]);
  assert.equal(await balance("own-1"), 100);
  const forged = apple.forge({ notificationType: "REFUND", notificationUUID: "forged", data: { bundleId: "com.example.app", environment: "Sandbox" }, signedDate: Date.now() });
  await assert.rejects(route.handler({ body: { signedPayload: forged } }, replyDouble()), { status: 401, code: "storePurchases.notification.unverified" },
    "a payload that does not verify is refused, not answered 200");
});
