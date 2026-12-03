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
  assert.equal(await balance("own-1"), 100);
  assert.equal((await storePurchases.receiveGoogleNotification("Bearer valid-push-token", voided)).status, "refunded");
  assert.equal(await balance("own-1"), 0);
  assert.equal(published.at(-1).type, "storePurchases.refunded");
});
