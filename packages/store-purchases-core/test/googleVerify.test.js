import assert from "node:assert/strict";
import test from "node:test";
import { createTestPlayStore } from "./support/fakeStores.js";
import { as, startStore } from "./support/storeHarness.js";

const CREDITS = (accountToken, fields = {}) => ({
  orderId: "GPA.3300-0000-0000-00001", purchaseState: 0, consumptionState: 0, acknowledgementState: 0,
  purchaseTimeMillis: String(Date.parse("2026-12-03T10:00:00Z")), purchaseType: 0, regionCode: "IT",
  obfuscatedExternalAccountId: accountToken, ...fields
});

test("a Play purchase confirmed with Google grants once into the intent's account, then is consumed", async (t) => {
  const play = createTestPlayStore();
  const { storePurchases, balance, knex } = await startStore(t, { stores: { apple: null, google: play.store } });
  const intent = await storePurchases.createIntent({ productId: "credits-100", subjectId: "team" }, as(2));
  play.record("token-1", CREDITS(intent.obfuscatedAccountId));
  assert.equal((await storePurchases.confirmGooglePurchase({ productId: "credits_100", purchaseToken: "token-1" })).status, "granted");
  assert.equal((await storePurchases.confirmGooglePurchase({ productId: "credits_100", purchaseToken: "token-1" })).status, "granted");
  assert.equal(await balance("team"), 100, "granted once");
  assert.deepEqual(play.acknowledged, [["consume", "token-1"]], "consumed once, after the grant");
  const [row] = await knex("store_purchase_ledger");
  assert.deepEqual([row.id, row.price_status, row.storefront], ["google_play:sandbox:GPA.3300-0000-0000-00001", "awaiting_report", "IT"]);

  play.record("token-2", CREDITS("", { orderId: "GPA.3300-0000-0000-00002" }));
  assert.equal((await storePurchases.confirmGooglePurchase({ productId: "credits_100", purchaseToken: "token-2" })).status, "unattributed");
  play.record("token-3", CREDITS(intent.obfuscatedAccountId, { orderId: "GPA.3300-0000-0000-00003", purchaseState: 2 }));
  assert.equal((await storePurchases.confirmGooglePurchase({ productId: "credits_100", purchaseToken: "token-3" })).status, "pending", "a pending payment grants nothing yet");
});

test("a notification whose push token does not check is refused; a voided purchase takes the grant back", async (t) => {
  const play = createTestPlayStore();
  const { storePurchases, balance, published } = await startStore(t, { stores: { apple: null, google: play.store } });
  const intent = await storePurchases.createIntent({ productId: "credits-100", subjectId: "own-1" }, as(1));
  play.record("token-1", CREDITS(intent.obfuscatedAccountId));
  await storePurchases.confirmGooglePurchase({ productId: "credits_100", purchaseToken: "token-1" });
  const voided = play.push({ voidedPurchaseNotification: { purchaseToken: "token-1", orderId: "GPA.3300-0000-0000-00001", productType: 2, refundType: 1 } });
  assert.equal(await storePurchases.receiveGoogleNotification("Bearer forged", voided), null);
  // Google signs any account's token for any audience: only the push subscription's own account is believed.
  assert.equal(await storePurchases.receiveGoogleNotification("Bearer another-account-token", voided), null);
  assert.equal(await storePurchases.receiveGoogleNotification("Bearer unverified-email-token", voided), null);
  assert.equal(await balance("own-1"), 100);
  assert.equal((await storePurchases.receiveGoogleNotification("Bearer valid-push-token", voided)).status, "refunded");
  assert.equal(await balance("own-1"), 0);
  assert.equal(published.at(-1).type, "storePurchases.refunded");
});

test("a voided Play order is the one taken back, even when the subscription's renewals share its purchase token", async (t) => {
  const play = createTestPlayStore();
  const { storePurchases, knex, features, balance } = await startStore(t, { stores: { apple: null, google: play.store } });
  const intent = await storePurchases.createIntent({ productId: "pro-monthly", subjectId: "own-1" }, as(1));
  const subscription = (latestOrderId) => ({
    latestOrderId,
    lineItems: [{ productId: "pro_monthly", expiryTime: "2027-01-03T10:00:00Z" }],
    subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
    acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
    externalAccountIdentifiers: { obfuscatedExternalAccountId: intent.obfuscatedAccountId },
    startTime: "2026-11-03T10:00:00Z",
    regionCode: "IT",
    testPurchase: {}
  });
  play.record("sub-1", subscription("GPA.9"));
  assert.equal((await storePurchases.confirmGooglePurchase({ productId: "pro_monthly", purchaseToken: "sub-1" })).status, "granted");
  play.record("sub-1", subscription("GPA.9..0"));
  await storePurchases.receiveGoogleNotification("Bearer valid-push-token",
    play.push({ subscriptionNotification: { purchaseToken: "sub-1", notificationType: 2, subscriptionId: "pro_monthly" } }, "m2"));
  assert.deepEqual((await knex("store_purchase_ledger").orderBy("transaction_id")).map((row) => row.transaction_id), ["GPA.9", "GPA.9..0"]);

  const voided = play.push({ voidedPurchaseNotification: { purchaseToken: "sub-1", orderId: "GPA.9", productType: 1, refundType: 1 } }, "m3");
  assert.equal((await storePurchases.receiveGoogleNotification("Bearer valid-push-token", voided)).status, "refunded");
  const refunded = Object.fromEntries((await knex("store_purchase_ledger")).map((row) => [row.transaction_id, row.refund_state || ""]));
  assert.deepEqual(refunded, { "GPA.9": "refunded", "GPA.9..0": "" });
  assert.deepEqual(await features("own-1"), ["export"], "a past order's refund leaves the paid current period's access");
  assert.equal(await balance("own-1"), 100, "the voided order's renewal credits are taken back, the current period's stay");

  const current = play.push({ voidedPurchaseNotification: { purchaseToken: "sub-1", orderId: "GPA.9..0", productType: 1, refundType: 1 } }, "m4");
  assert.equal((await storePurchases.receiveGoogleNotification("Bearer valid-push-token", current)).status, "refunded");
  assert.deepEqual(await features("own-1"), [], "voiding the current order ends the access");
});

test("a verified Google notification whose data is not JSON is ignored, not a server error", async (t) => {
  const play = createTestPlayStore();
  const { storePurchases, logger } = await startStore(t, { stores: { apple: null, google: play.store } });
  const body = { message: { messageId: "m9", data: Buffer.from("not json").toString("base64") } };
  assert.equal((await storePurchases.receiveGoogleNotification("Bearer valid-push-token", body)).status, "ignored");
  assert.equal(logger.warnings.length, 1);
  assert.equal(await storePurchases.receiveGoogleNotification("Bearer forged", body), null, "an unverified one is still refused");
});
