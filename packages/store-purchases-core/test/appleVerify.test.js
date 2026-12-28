import assert from "node:assert/strict";
import test from "node:test";
import { createTestAppStore } from "./support/fakeStores.js";
import { as, startStore } from "./support/storeHarness.js";

test("an App Store transaction verified to the root and read again from Apple grants once into the intent's account", async (t) => {
  const apple = createTestAppStore();
  const { storePurchases, balance, published, knex } = await startStore(t, { stores: { apple: apple.store, google: null } });
  const intent = await storePurchases.createIntent({ productId: "credits-100", subjectId: "own-1" }, as(1));
  const result = await storePurchases.confirmAppleTransaction({ signedTransaction: apple.issue({ appAccountToken: intent.appAccountToken }) });
  assert.equal(result.status, "granted");
  assert.equal(result.finish, true, "the app finishes the transaction after the grant");
  assert.equal(await balance("own-1"), 100);
  assert.deepEqual(published.map((event) => [event.type, event.subjectId, event.units]), [["storePurchases.confirmed", "own-1", 100]]);
  const [row] = await knex("store_purchase_ledger");
  assert.deepEqual([row.id, row.environment, Number(row.price_milli), row.currency, row.storefront, Number(row.commission_milli), Number(row.proceeds_milli), row.money_status, row.buyer_user_id],
    ["app_store:sandbox:2000000000000001", "sandbox", 4990, "EUR", "ITA", 749, 4241, "estimated", "1"]);
});

test("a forged signature is refused, and a transaction without this server's intent is recorded but grants nothing", async (t) => {
  const apple = createTestAppStore();
  const { storePurchases, balance, logger, knex } = await startStore(t, { stores: { apple: apple.store, google: null } });
  await assert.rejects(storePurchases.confirmAppleTransaction({ signedTransaction: apple.forge({ transactionId: "9", bundleId: "com.example.app", signedDate: Date.now(), environment: "Sandbox" }) }),
    { status: 400, code: "storePurchases.purchase.unverified" }, "a refusal naming the problem, not a server fault");
  await assert.rejects(storePurchases.confirmAppleTransaction({ signedTransaction: "not-a-jws" }), { status: 400, code: "storePurchases.purchase.unverified" });
  await assert.rejects(storePurchases.receiveAppleNotification({ signedPayload: apple.forge({ notificationType: "REFUND", notificationUUID: "forged", data: { bundleId: "com.example.app", environment: "Sandbox" }, signedDate: Date.now() }) }),
    { status: 401, code: "storePurchases.notification.unverified" });
  const unknown = await storePurchases.confirmAppleTransaction({ signedTransaction: apple.issue({ transactionId: "3", appAccountToken: "00000000-0000-4000-8000-000000000000" }) });
  assert.equal(unknown.status, "unattributed");
  assert.equal(await balance("own-1"), 0);
  assert.equal((await knex("store_purchase_ledger").first()).attributed, 0);
  assert.match(logger.warnings[0].message, /no purchase intent this server issued/u);

  const intent = await storePurchases.createIntent({ productId: "pro-monthly", subjectId: "own-1" }, as(1));
  const wrongProduct = await storePurchases.confirmAppleTransaction({ signedTransaction: apple.issue({ transactionId: "4", appAccountToken: intent.appAccountToken }) });
  assert.equal(wrongProduct.status, "unattributed", "an intent for another product attributes nothing");
});

test("outside production a real App Store purchase is refused before anything is recorded", async (t) => {
  const apple = createTestAppStore();
  const { storePurchases, knex } = await startStore(t, { stores: { apple: apple.store, google: null } });
  const signed = apple.issue({ transactionId: "5", environment: "Production" });
  await assert.rejects(storePurchases.confirmAppleTransaction({ signedTransaction: signed }),
    { status: 409, code: "storePurchases.purchase.productionOnly", message: "Only production takes real store purchases." });
  assert.equal((await knex("store_purchase_ledger")).length, 0);
});

test("a store this server has no settings for refuses its purchases and notifications with 503", async (t) => {
  const { storePurchases, knex } = await startStore(t, { stores: { apple: null, google: null } });
  const unconfigured = { status: 503, code: "storePurchases.store.unconfigured", message: "Purchases from this store are not configured on this server." };
  await assert.rejects(storePurchases.confirmAppleTransaction({ signedTransaction: "anything" }), unconfigured);
  await assert.rejects(storePurchases.receiveAppleNotification({ signedPayload: "anything" }), unconfigured);
  await assert.rejects(storePurchases.confirmGooglePurchase({ productId: "credits_100", purchaseToken: "token" }), unconfigured);
  await assert.rejects(storePurchases.receiveGoogleNotification("Bearer valid-push-token", { message: {} }), unconfigured);
  assert.equal((await knex("store_purchase_ledger")).length, 0);
});
