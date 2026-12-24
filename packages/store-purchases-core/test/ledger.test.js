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

const GOOGLE_HEADER = "Description,Transaction Date,Transaction Time,Tax Type,Transaction Type,Refund Type,Product Title,Product id,Product Type,Sku Id,Hardware,Buyer Country,Buyer State,Buyer Postal Code,Buyer Currency,Amount (Buyer Currency),Currency Conversion Rate,Merchant Currency,Amount (Merchant Currency)";

test("reconciling a Google report sends as many statements for 3 orders as for 300, beside 10,000 other rows", async (t) => {
  const { storePurchases, knex } = await startStore(t, { stores: { apple: null, google: null } });
  const others = Array.from({ length: 10_000 }, (_, index) => ({
    id: `google_play:production:OTHER.${index}`, source: "google_play", environment: "production", transaction_id: `OTHER.${index}`,
    store_product_id: "credits_100", attributed: false, price_status: "reported", money_status: "estimated", purchased_at: "2026-10-01 00:00:00"
  }));
  for (let start = 0; start < others.length; start += 500) await knex("store_purchase_ledger").insert(others.slice(start, start + 500));
  let next = 1;
  await expectFlatQueries({
    sizes: [3, 300],
    environment: process.env,
    knex,
    async seed(size) {
      const orders = Array.from({ length: size }, () => `GPA.${next++}`);
      const rows = orders.map((orderId) => ({
        id: `google_play:sandbox:${orderId}`, source: "google_play", environment: "sandbox", transaction_id: orderId,
        store_product_id: "credits_100", product_id: "credits-100", attributed: false, price_status: "awaiting_report",
        money_status: "estimated", purchased_at: "2026-11-14 18:00:00"
      }));
      for (let start = 0; start < rows.length; start += 500) await knex("store_purchase_ledger").insert(rows.slice(start, start + 500));
      const lines = orders.map((orderId) => `${orderId},2026-11-14,10:00:00 PST,,Charge,,100 credits,com.example.app,inapp,credits_100,,IT,,,EUR,4.99,1.08,USD,5.39`);
      return { source: "google_play", environment: "sandbox", reportName: `earnings-${size}.csv`, report: [GOOGLE_HEADER, ...lines].join("\n"), from: "2026-11-01", before: "2026-12-01" };
    },
    run: (input) => storePurchases.reconcileReport(input, as(3))
  });
  const [{ reconciled }] = await knex("store_purchase_ledger").where({ money_status: "reconciled" }).count({ reconciled: "*" });
  assert.equal(Number(reconciled), 303, "every order of both reports was matched");
});

/** The SQL a piece of work sends through knex. */
async function statementsOf(knex, work) {
  const sql = [];
  const listen = (query) => sql.push(String(query.sql));
  knex.on("query", listen);
  try {
    await work();
  } finally {
    knex.off("query", listen);
  }
  return sql;
}

// expectFlatQueries cannot excuse patchWhere's later chunks (its handle reports no row count for them), so the reads
// are counted here: the period's rows are never read into the request, only two grouped counts, and the writes are
// patchWhere's chunks of at most 500 rows.
test("reconciling an Apple report reads two grouped counts beside 100 of the period's purchases as beside 10,000", async (t) => {
  const { storePurchases, knex } = await startStore(t, { stores: { apple: null, google: null } });
  const header = "Start Date\tEnd Date\tUPC\tISRC/ISBN\tVendor Identifier\tQuantity\tPartner Share\tExtended Partner Share\tPartner Share Currency\tCustomer Price\tCustomer Currency\tCountry Of Sale";
  let next = 1;
  let total = 0;
  const measured = [];
  for (const size of [100, 9_900]) {
    const rows = Array.from({ length: size }, () => {
      const transactionId = `apple-${next++}`;
      return { id: `app_store:sandbox:${transactionId}`, source: "app_store", environment: "sandbox", transaction_id: transactionId, store_product_id: "com.example.credits100", attributed: false, price_status: "reported", money_status: "estimated", purchased_at: "2026-11-10 10:00:00" };
    });
    for (let start = 0; start < rows.length; start += 500) await knex("store_purchase_ledger").insert(rows.slice(start, start + 500));
    total += size;
    const report = [header, `11/01/2026\t11/30/2026\t\t\tcom.example.credits100\t${total}\t4.24\t${(4.24 * total).toFixed(2)}\tEUR\t4.99\tEUR\tIT`].join("\n");
    const input = { source: "app_store", environment: "sandbox", reportName: `financial-${total}.txt`, report, from: "2026-11-01", before: "2026-12-01" };
    const sql = await statementsOf(knex, async () => assert.deepEqual(await storePurchases.reconcileReport(input, as(3)), { reconciled: total, differences: [] }));
    const writes = sql.filter((statement) => /^update\b|\bfor (no key )?update$/iu.test(statement.trim()));
    const reads = sql.filter((statement) => /^select\b/iu.test(statement.trim()) && !writes.includes(statement));
    measured.push({ total, reads: reads.length, writes: writes.length });
  }
  assert.deepEqual(measured.map(({ reads }) => reads), [2, 2], "two grouped counts at either size");
  for (const { total: rows, writes } of measured) assert.ok(writes <= 2 * Math.ceil(rows / 500) + 4, `${writes} write statements for ${rows} rows: two per 500-row chunk, and each of the two patchWhere calls' last selection`);
  const [{ reconciled }] = await knex("store_purchase_ledger").where({ money_status: "reconciled" }).count({ reconciled: "*" });
  assert.equal(Number(reconciled), 10_000, "every purchase of the period was matched");
});
