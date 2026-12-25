import assert from "node:assert/strict";
import test from "node:test";
import { createTestAppStore } from "./support/fakeStores.js";
import { as, startStore } from "./support/storeHarness.js";

test("a refund after the credits are spent leaves a negative balance, announced with the balance after", async (t) => {
  const apple = createTestAppStore();
  const { storePurchases, balance, published, payments, merchant, knex } = await startStore(t, { stores: { apple: apple.store, google: null } });
  const scope = { ...merchant.sandbox, subjectId: "own-1" };
  const intent = await storePurchases.createIntent({ productId: "credits-100", subjectId: "own-1" }, as(1));
  await storePurchases.confirmAppleTransaction({ signedTransaction: apple.issue({ appAccountToken: intent.appAccountToken }) });
  await payments.debitCredits(scope, { reference: "use-1", units: 70 });

  const refund = apple.notify("REFUND", { transactionId: "2000000000000001", appAccountToken: intent.appAccountToken, revocationDate: Date.parse("2026-12-03T12:00:00Z"), revocationReason: 0 });
  assert.equal((await storePurchases.receiveAppleNotification({ signedPayload: refund })).status, "refunded");
  assert.equal((await storePurchases.receiveAppleNotification({ signedPayload: refund })).status, "refunded");
  assert.equal(await balance("own-1"), -70);
  const refunded = published.filter((event) => event.type === "storePurchases.refunded");
  assert.deepEqual(refunded.map((event) => [event.subjectId, event.units, event.balanceAfter]), [["own-1", 100, -70]], "once, with the balance after");
  await assert.rejects(payments.debitCredits(scope, { reference: "use-2", units: 1 }), { code: "payment_insufficient_credits" });
  const [row] = await knex("store_purchase_ledger");
  assert.deepEqual([row.refund_state, row.refund_reason], ["refunded", "0"]);

  const later = await storePurchases.createIntent({ productId: "credits-100", subjectId: "own-1" }, as(1));
  await storePurchases.confirmAppleTransaction({ signedTransaction: apple.issue({ transactionId: "2000000000000002", appAccountToken: later.appAccountToken }) });
  assert.equal(await balance("own-1"), 30, "the next purchase pays the deficit off first");

  // The 70 credits spent were never paid for once both purchases are refunded: the deficit comes back.
  const secondRefund = apple.notify("REFUND", { transactionId: "2000000000000002", appAccountToken: later.appAccountToken, revocationDate: Date.parse("2026-12-04T12:00:00Z"), revocationReason: 0 });
  assert.equal((await storePurchases.receiveAppleNotification({ signedPayload: secondRefund })).status, "refunded");
  assert.equal(await balance("own-1"), -70, "refunding the purchase that paid the deficit off brings the deficit back");
});

test("a refunded subscription loses its access and the renewal credits it granted", async (t) => {
  const apple = createTestAppStore();
  const { storePurchases, features, balance, published } = await startStore(t, { stores: { apple: apple.store, google: null } });
  const intent = await storePurchases.createIntent({ productId: "pro-monthly", subjectId: "own-1" }, as(1));
  const subscription = { transactionId: "20", originalTransactionId: "20", productId: "com.example.pro.monthly", type: "Auto-Renewable Subscription", expiresDate: Date.now() + 86_400_000, appAccountToken: intent.appAccountToken };
  await storePurchases.confirmAppleTransaction({ signedTransaction: apple.issue(subscription) });
  assert.deepEqual(await features("own-1"), ["export"]);
  assert.equal(await balance("own-1"), 100);
  await storePurchases.receiveAppleNotification({ signedPayload: apple.notify("REFUND", { ...subscription, revocationDate: Date.now(), revocationReason: 1 }) });
  assert.deepEqual(await features("own-1"), []);
  assert.equal(await balance("own-1"), 0, "the plan's renewal credits go back with the refund");
  assert.deepEqual(published.filter((event) => event.type === "storePurchases.refunded").map((event) => [event.units, event.balanceAfter]), [[100, 0]]);
});

test("refunding a past subscription period leaves the renewal's credits, once the past period's credits expired", async (t) => {
  const apple = createTestAppStore();
  const { storePurchases, balance } = await startStore(t, { stores: { apple: apple.store, google: null } });
  const intent = await storePurchases.createIntent({ productId: "pro-monthly", subjectId: "own-1" }, as(1));
  const period = (transactionId, expiresDate) => ({ transactionId, originalTransactionId: "30", productId: "com.example.pro.monthly", type: "Auto-Renewable Subscription", expiresDate, appAccountToken: intent.appAccountToken });
  await storePurchases.confirmAppleTransaction({ signedTransaction: apple.issue(period("30", Date.now() - 60_000)) });
  await storePurchases.confirmAppleTransaction({ signedTransaction: apple.issue(period("31", Date.now() + 86_400_000)) });
  assert.equal(await balance("own-1"), 100, "the first period's credits expired; the renewal's are unspent");
  await storePurchases.receiveAppleNotification({ signedPayload: apple.notify("REFUND", { ...period("30", Date.now() - 60_000), revocationDate: Date.now(), revocationReason: 1 }) });
  assert.equal(await balance("own-1"), 100, "the expired, unspent credits of the refunded period take nothing from the renewal's");
});
