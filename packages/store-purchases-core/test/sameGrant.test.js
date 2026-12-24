import assert from "node:assert/strict";
import test from "node:test";
import { createTestAppStore, createTestPlayStore } from "./support/fakeStores.js";
import { PRODUCTS, as, startStore } from "./support/storeHarness.js";

test("a store pack grants exactly what its web counterpart grants, from either store", async (t) => {
  const apple = createTestAppStore();
  const play = createTestPlayStore();
  const { storePurchases, balance, payments, merchant } = await startStore(t, { stores: { apple: apple.store, google: play.store } });
  // The web's top-up of the same pack.
  await payments.grantCredits({ ...merchant.sandbox, subjectId: "web-buyer" }, { reference: "web:topup-1", units: PRODUCTS.products["credits-100"].grant.credits, expiresAt: null });
  const appleIntent = await storePurchases.createIntent({ productId: "credits-100", subjectId: "own-1" }, as(1));
  await storePurchases.confirmAppleTransaction({ signedTransaction: apple.issue({ appAccountToken: appleIntent.appAccountToken }) });
  const playIntent = await storePurchases.createIntent({ productId: "credits-100", subjectId: "own-2" }, as(2));
  play.record("t", { orderId: "GPA.1", purchaseState: 0, purchaseTimeMillis: String(Date.parse("2026-12-03T10:00:00Z")), purchaseType: 0, obfuscatedExternalAccountId: playIntent.obfuscatedAccountId });
  await storePurchases.confirmGooglePurchase({ productId: "credits_100", purchaseToken: "t" });
  assert.deepEqual([await balance("web-buyer"), await balance("own-1"), await balance("own-2")], [100, 100, 100]);
});

test("a store subscription grants its plan's features and renewal credits until it ends", async (t) => {
  const apple = createTestAppStore();
  const { storePurchases, balance, features, published } = await startStore(t, { stores: { apple: apple.store, google: null } });
  const intent = await storePurchases.createIntent({ productId: "pro-monthly", subjectId: "own-1" }, as(1));
  const expiresDate = Date.now() + 30 * 24 * 3600 * 1000;
  await storePurchases.confirmAppleTransaction({ signedTransaction: apple.issue({ transactionId: "10", originalTransactionId: "10", productId: "com.example.pro.monthly", type: "Auto-Renewable Subscription", expiresDate, appAccountToken: intent.appAccountToken }) });
  assert.deepEqual(await features("own-1"), ["export"]);
  assert.equal(await balance("own-1"), 100, "the plan's renewal credits, as a web subscription gets");
  await storePurchases.receiveAppleNotification({ signedPayload: apple.notify("EXPIRED", { transactionId: "10", originalTransactionId: "10", productId: "com.example.pro.monthly", type: "Auto-Renewable Subscription", expiresDate, appAccountToken: intent.appAccountToken }) });
  assert.deepEqual(await features("own-1"), []);
  assert.equal(published.at(-1).type, "storePurchases.expired");
});

test("an expiry whose renewal was never recorded still ends the subscription it belongs to", async (t) => {
  const apple = createTestAppStore();
  const { storePurchases, features } = await startStore(t, { stores: { apple: apple.store, google: null } });
  const intent = await storePurchases.createIntent({ productId: "pro-monthly", subjectId: "own-1" }, as(1));
  const subscription = { originalTransactionId: "40", productId: "com.example.pro.monthly", type: "Auto-Renewable Subscription", appAccountToken: intent.appAccountToken };
  await storePurchases.confirmAppleTransaction({ signedTransaction: apple.issue({ ...subscription, transactionId: "40", expiresDate: Date.now() + 86_400_000 }) });
  assert.deepEqual(await features("own-1"), ["export"]);
  const expired = apple.notify("EXPIRED", { ...subscription, transactionId: "41", expiresDate: Date.now() - 60_000 });
  assert.equal((await storePurchases.receiveAppleNotification({ signedPayload: expired })).status, "expired");
  assert.deepEqual(await features("own-1"), []);
});
