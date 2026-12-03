import assert from "node:assert/strict";
import test from "node:test";
import { createTestAppStore } from "./support/fakeStores.js";
import { as, startStore } from "./support/storeHarness.js";

test("the same transaction confirmed twice at once, and again by a notification, grants once and announces once", async (t) => {
  const apple = createTestAppStore();
  const { storePurchases, balance, published, knex } = await startStore(t, { stores: { apple: apple.store, google: null } });
  const intent = await storePurchases.createIntent({ productId: "credits-100", subjectId: "own-1" }, as(1));
  const signedTransaction = apple.issue({ appAccountToken: intent.appAccountToken });
  const results = await Promise.all([
    storePurchases.confirmAppleTransaction({ signedTransaction }),
    storePurchases.confirmAppleTransaction({ signedTransaction })
  ]);
  assert.deepEqual(results.map((result) => result.status), ["granted", "granted"]);
  await storePurchases.receiveAppleNotification({ signedPayload: apple.notify("ONE_TIME_CHARGE", { transactionId: "2000000000000001", appAccountToken: intent.appAccountToken }) });
  assert.equal(await balance("own-1"), 100);
  assert.equal(published.filter((event) => event.type === "storePurchases.confirmed").length, 1);
  assert.equal((await knex("store_purchase_ledger")).length, 1);
});
