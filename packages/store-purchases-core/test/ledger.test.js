import assert from "node:assert/strict";
import test from "node:test";
import { expectFlatQueries } from "@jskit-ai/resource-runtime/test";
import { createTestAppStore } from "./support/fakeStores.js";
import { as, startStore } from "./support/storeHarness.js";

test("confirming a purchase sends as many statements beside 100 ledger rows as beside 10,000", async (t) => {
  const apple = createTestAppStore();
  const { storePurchases, knex } = await startStore(t, { stores: { apple: apple.store, google: null } });
  let next = 1;
  const counts = await expectFlatQueries({
    sizes: [100, 10_000],
    environment: process.env,
    knex,
    async seed(size) {
      const rows = Array.from({ length: size }, () => {
        const transactionId = `seed-${next++}`;
        return { id: `app_store:sandbox:${transactionId}`, source: "app_store", environment: "sandbox", transaction_id: transactionId, store_product_id: "com.example.credits100", attributed: false, price_status: "reported", money_status: "estimated", purchased_at: "2026-11-01 00:00:00" };
      });
      for (let start = 0; start < rows.length; start += 500) await knex("store_purchase_ledger").insert(rows.slice(start, start + 500));
      const intent = await storePurchases.createIntent({ productId: "credits-100", subjectId: "own-1" }, as(1));
      return apple.issue({ transactionId: `new-${size}`, originalTransactionId: `new-${size}`, appAccountToken: intent.appAccountToken });
    },
    run: (signedTransaction) => storePurchases.confirmAppleTransaction({ signedTransaction })
  });
  assert.equal(counts.length, 2);
});
