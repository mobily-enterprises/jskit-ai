import assert from "node:assert/strict";
import test from "node:test";
import { createTestAppStore, createTestPlayStore } from "./support/fakeStores.js";
import { as, startStore } from "./support/storeHarness.js";

const DAY = 86_400_000;

test("an App Store billing retry keeps the plan until its grace period ends, then expires it once", async (t) => {
  const apple = createTestAppStore();
  const { storePurchases, features, payments, merchant, published } = await startStore(t, { stores: { apple: apple.store, google: null } });
  const intent = await storePurchases.createIntent({ productId: "pro-monthly", subjectId: "own-1" }, as(1));
  const subscription = { transactionId: "50", originalTransactionId: "50", productId: "com.example.pro.monthly", type: "Auto-Renewable Subscription", expiresDate: Date.now() - 60_000, appAccountToken: intent.appAccountToken };
  await storePurchases.confirmAppleTransaction({ signedTransaction: apple.issue(subscription) });
  assert.deepEqual(await features("own-1"), [], "the paid period has ended");

  const graceEndsAt = Date.now() + 3 * DAY;
  const noGrace = apple.notify("DID_FAIL_TO_RENEW", subscription);
  assert.equal((await storePurchases.receiveAppleNotification({ signedPayload: noGrace })).status, "ignored", "a failed renewal without a grace period changes nothing");
  const retry = apple.notify("DID_FAIL_TO_RENEW", subscription, { subtype: "GRACE_PERIOD", renewalFields: { gracePeriodExpiresDate: graceEndsAt } });
  assert.equal((await storePurchases.receiveAppleNotification({ signedPayload: retry })).status, "grace");
  assert.deepEqual(await features("own-1"), ["export"], "the grace period grants the plan");
  const [state] = (await payments.inspect({ ...merchant.sandbox, subjectId: "own-1" })).subscriptions;
  assert.deepEqual([state.storeStatus, state.periodEnd], ["grace", graceEndsAt]);
  assert.equal(published.some((event) => event.type === "storePurchases.expired"), false);

  const ended = apple.notify("GRACE_PERIOD_EXPIRED", subscription);
  assert.equal((await storePurchases.receiveAppleNotification({ signedPayload: ended })).status, "expired");
  assert.equal((await storePurchases.receiveAppleNotification({ signedPayload: ended })).status, "expired");
  assert.deepEqual(await features("own-1"), []);
  assert.deepEqual(published.filter((event) => event.type === "storePurchases.expired").map((event) => [event.subjectId, event.productId, event.transactionId]),
    [["own-1", "pro-monthly", "50"]], "announced once");
});

test("a Play subscription in its grace period keeps the plan, and its expiry ends it once", async (t) => {
  const play = createTestPlayStore();
  const { storePurchases, features, payments, merchant, published } = await startStore(t, { stores: { apple: null, google: play.store } });
  const intent = await storePurchases.createIntent({ productId: "pro-monthly", subjectId: "own-1" }, as(1));
  const subscription = (subscriptionState, expiryTime) => ({
    latestOrderId: "GPA.20",
    lineItems: [{ productId: "pro_monthly", expiryTime: new Date(expiryTime).toISOString() }],
    subscriptionState,
    acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
    externalAccountIdentifiers: { obfuscatedExternalAccountId: intent.obfuscatedAccountId },
    startTime: "2026-11-03T10:00:00Z",
    testPurchase: {}
  });
  const notify = (messageId) => storePurchases.receiveGoogleNotification("Bearer valid-push-token",
    play.push({ subscriptionNotification: { purchaseToken: "sub-20", notificationType: 6, subscriptionId: "pro_monthly" } }, messageId));
  play.record("sub-20", subscription("SUBSCRIPTION_STATE_ACTIVE", Date.now() + DAY));
  assert.equal((await storePurchases.confirmGooglePurchase({ productId: "pro_monthly", purchaseToken: "sub-20" })).status, "granted");

  const graceEndsAt = Date.parse(new Date(Date.now() + 3 * DAY).toISOString());
  play.record("sub-20", subscription("SUBSCRIPTION_STATE_IN_GRACE_PERIOD", graceEndsAt));
  assert.equal((await notify("m-grace")).status, "grace");
  assert.deepEqual(await features("own-1"), ["export"]);
  const [state] = (await payments.inspect({ ...merchant.sandbox, subjectId: "own-1" })).subscriptions;
  assert.deepEqual([state.storeStatus, state.periodEnd], ["grace", graceEndsAt]);

  play.record("sub-20", subscription("SUBSCRIPTION_STATE_EXPIRED", Date.now() - 60_000));
  assert.equal((await notify("m-expired")).status, "expired");
  assert.equal((await notify("m-expired")).status, "expired");
  assert.deepEqual(await features("own-1"), []);
  assert.deepEqual(published.filter((event) => event.type === "storePurchases.expired").map((event) => [event.subjectId, event.productId, event.transactionId]),
    [["own-1", "pro-monthly", "GPA.20"]], "announced once");
});

test("a Play one-time product notification confirms the purchase it names with Google and grants it once", async (t) => {
  const play = createTestPlayStore();
  const { storePurchases, balance, published } = await startStore(t, { stores: { apple: null, google: play.store } });
  const intent = await storePurchases.createIntent({ productId: "credits-100", subjectId: "own-1" }, as(1));
  play.record("token-otp", { orderId: "GPA.30", purchaseState: 0, acknowledgementState: 0, purchaseTimeMillis: String(Date.now()), purchaseType: 0, obfuscatedExternalAccountId: intent.obfuscatedAccountId });
  const pushed = play.push({ oneTimeProductNotification: { version: "1.0", notificationType: 1, purchaseToken: "token-otp", sku: "credits_100" } }, "m-otp");
  const result = await storePurchases.receiveGoogleNotification("Bearer valid-push-token", pushed);
  assert.deepEqual([result.status, result.productId, result.subjectId], ["granted", "credits-100", "own-1"]);
  assert.equal((await storePurchases.receiveGoogleNotification("Bearer valid-push-token", pushed)).status, "granted");
  assert.equal(await balance("own-1"), 100, "granted once");
  assert.deepEqual(play.acknowledged, [["consume", "token-otp"]]);
  assert.deepEqual(published.map((event) => event.type), ["storePurchases.confirmed"]);
});
