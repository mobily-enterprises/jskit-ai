import assert from "node:assert/strict";
import test from "node:test";
import { matchApple, matchGoogle, parseAppleFinancial, parseGoogleEarnings } from "../src/server/reconcile.js";
import { createTestAppStore, createTestPlayStore } from "./support/fakeStores.js";
import { as, startStore } from "./support/storeHarness.js";

const OPERATOR = as(3);
const GOOGLE_REPORT = [
  "Description,Transaction Date,Transaction Time,Tax Type,Transaction Type,Refund Type,Product Title,Product id,Product Type,Sku Id,Hardware,Buyer Country,Buyer State,Buyer Postal Code,Buyer Currency,Amount (Buyer Currency),Currency Conversion Rate,Merchant Currency,Amount (Merchant Currency)",
  "GPA.1,2026-11-14,10:00:00 PST,,Charge,,100 credits,com.example.app,inapp,credits_100,,IT,,,EUR,4.99,1.08,USD,5.39",
  "GPA.1,2026-11-14,10:00:00 PST,,Google fee,,100 credits,com.example.app,inapp,credits_100,,IT,,,EUR,-0.75,1.08,USD,-0.81",
  "GPA.1,2026-11-14,10:00:00 PST,VAT,Tax,,100 credits,com.example.app,inapp,credits_100,,IT,,,EUR,-0.90,1.08,USD,-0.97",
  "GPA.2,2026-11-15,10:00:00 PST,,Charge,,100 credits,com.example.app,inapp,credits_100,,IT,,,EUR,4.99,1.08,USD,5.39",
  "GPA.3,2026-11-16,10:00:00 PST,,Charge refund,Full,100 credits,com.example.app,inapp,credits_100,,IT,,,EUR,-4.99,1.08,USD,-5.39"
].join("\n");

async function buyOnPlay(storePurchases, play, orderId, token) {
  const intent = await storePurchases.createIntent({ productId: "credits-100", subjectId: "own-1" }, as(1));
  play.record(token, { orderId, purchaseState: 0, purchaseTimeMillis: String(Date.parse("2026-11-14T18:00:00Z")), purchaseType: 0, regionCode: "IT", obfuscatedExternalAccountId: intent.obfuscatedAccountId });
  await storePurchases.confirmGooglePurchase({ productId: "credits_100", purchaseToken: token });
}

test("Google's earnings report fills each order's money and lists what differs, as someone allowed to reconcile", async (t) => {
  const play = createTestPlayStore();
  const { storePurchases, knex } = await startStore(t, { stores: { apple: null, google: play.store } });
  await buyOnPlay(storePurchases, play, "GPA.1", "t1");
  await buyOnPlay(storePurchases, play, "GPA.3", "t3");
  const input = { source: "google_play", environment: "sandbox", reportName: "earnings_202611.csv", report: GOOGLE_REPORT, from: "2026-11-01", before: "2026-12-01" };
  await assert.rejects(storePurchases.reconcileReport(input, as(1)), { statusCode: 403, code: "storePurchases.reconcile.forbidden" });

  const result = await storePurchases.reconcileReport(input, OPERATOR);
  assert.equal(result.reconciled, 2);
  assert.deepEqual(result.differences, [
    { kind: "missing_in_ledger", reference: "GPA.2" },
    { kind: "refund_unknown", reference: "GPA.3" }
  ]);
  const row = await knex("store_purchase_ledger").where({ transaction_id: "GPA.1" }).first();
  assert.deepEqual([Number(row.price_milli), row.currency, row.price_status, Number(row.commission_milli), Number(row.report_tax_milli), Number(row.report_proceeds_milli), row.money_status, row.report_period],
    [4990, "EUR", "reported", 810, -970, 3610, "reconciled", "2026-11"]);
});

test("a production report never matches sandbox purchases, even with the same order ids", async (t) => {
  const play = createTestPlayStore();
  const { storePurchases, knex } = await startStore(t, { stores: { apple: null, google: play.store } });
  await buyOnPlay(storePurchases, play, "GPA.1", "t1");
  const input = { source: "google_play", environment: "production", reportName: "earnings_202611.csv", report: GOOGLE_REPORT, from: "2026-11-01", before: "2026-12-01" };
  const result = await storePurchases.reconcileReport(input, OPERATOR);
  assert.equal(result.reconciled, 0);
  assert.deepEqual(result.differences.map((difference) => `${difference.kind} ${difference.reference}`),
    ["missing_in_ledger GPA.1", "missing_in_ledger GPA.2", "missing_in_ledger GPA.3"]);
  assert.equal((await knex("store_purchase_ledger").where({ transaction_id: "GPA.1" }).first()).money_status === "reconciled", false);
});

test("Apple's financial report is matched as totals per product for the period", async (t) => {
  const apple = createTestAppStore();
  const { storePurchases, knex } = await startStore(t, { stores: { apple: apple.store, google: null } });
  for (const transactionId of ["1", "2"]) {
    const intent = await storePurchases.createIntent({ productId: "credits-100", subjectId: "own-1" }, as(1));
    await storePurchases.confirmAppleTransaction({ signedTransaction: apple.issue({ transactionId, originalTransactionId: transactionId, appAccountToken: intent.appAccountToken, purchaseDate: Date.parse("2026-11-10T10:00:00Z") }) });
  }
  const header = "Start Date\tEnd Date\tUPC\tISRC/ISBN\tVendor Identifier\tQuantity\tPartner Share\tExtended Partner Share\tPartner Share Currency\tCustomer Price\tCustomer Currency\tCountry Of Sale";
  const report = (units) => [header, `11/01/2026\t11/30/2026\t\t\tcom.example.credits100\t${units}\t4.24\t${(4.24 * units).toFixed(2)}\tEUR\t4.99\tEUR\tIT`].join("\n");
  const input = { source: "app_store", environment: "sandbox", reportName: "financial_202611.txt", from: "2026-11-01", before: "2026-12-01" };
  assert.deepEqual((await storePurchases.reconcileReport({ ...input, report: report(3) }, OPERATOR)).differences,
    [{ kind: "units_mismatch", reference: "com.example.credits100", ledger: 2, report: 3 }]);
  await assert.rejects(storePurchases.reconcileReport({ ...input, from: "last month", report: report(2) }, OPERATOR), { statusCode: 400, code: "storePurchases.reconcile.periodInvalid" });
  const matched = await storePurchases.reconcileReport({ ...input, report: report(2) }, OPERATOR);
  assert.deepEqual([matched.reconciled, matched.differences], [2, []]);
  const rows = await knex("store_purchase_ledger").select("report_proceeds_milli", "money_status");
  assert.deepEqual(rows.map((row) => [Number(row.report_proceeds_milli), row.money_status]), [[4240, "reconciled"], [4240, "reconciled"]]);
});

test("Apple's report counts a sale in the month it was made and its refund in the month it was refunded", async (t) => {
  const apple = createTestAppStore();
  const { storePurchases, knex } = await startStore(t, { stores: { apple: apple.store, google: null } });
  const bought = {};
  for (const transactionId of ["1", "2"]) {
    const intent = await storePurchases.createIntent({ productId: "credits-100", subjectId: "own-1" }, as(1));
    bought[transactionId] = { transactionId, originalTransactionId: transactionId, appAccountToken: intent.appAccountToken, purchaseDate: Date.parse("2026-11-10T10:00:00Z") };
    await storePurchases.confirmAppleTransaction({ signedTransaction: apple.issue(bought[transactionId]) });
  }
  await storePurchases.receiveAppleNotification({ signedPayload: apple.notify("REFUND", { ...bought["2"], revocationDate: Date.parse("2026-12-03T12:00:00Z"), revocationReason: 0 }) });
  const header = "Start Date\tEnd Date\tUPC\tISRC/ISBN\tVendor Identifier\tQuantity\tPartner Share\tExtended Partner Share\tPartner Share Currency\tCustomer Price\tCustomer Currency\tCountry Of Sale";
  const report = (month, units) => [header, `${month}/01/2026\t${month}/30/2026\t\t\tcom.example.credits100\t${units}\t4.24\t${(4.24 * units).toFixed(2)}\tEUR\t4.99\tEUR\tIT`].join("\n");
  const november = await storePurchases.reconcileReport({ source: "app_store", environment: "sandbox", reportName: "financial_202611.txt", report: report(11, 2), from: "2026-11-01", before: "2026-12-01" }, OPERATOR);
  assert.deepEqual([november.reconciled, november.differences], [2, []], "November sold both; the December refund is not November's");
  const rows = await knex("store_purchase_ledger").orderBy("transaction_id").select("report_proceeds_milli");
  assert.deepEqual(rows.map((row) => Number(row.report_proceeds_milli)), [4240, 4240], "Apple paid November's proceeds for both");
  const december = await storePurchases.reconcileReport({ source: "app_store", environment: "sandbox", reportName: "financial_202612.txt", report: report(12, -1), from: "2026-12-01", before: "2027-01-01" }, OPERATOR);
  assert.deepEqual(december.differences, [], "December's report returns the one refunded in December");
});

test("a sale refunded in the month it was made is reconciled with no proceeds, as Apple paid none for it", async (t) => {
  const apple = createTestAppStore();
  const { storePurchases, knex } = await startStore(t, { stores: { apple: apple.store, google: null } });
  const bought = {};
  for (const transactionId of ["1", "2"]) {
    const intent = await storePurchases.createIntent({ productId: "credits-100", subjectId: "own-1" }, as(1));
    bought[transactionId] = { transactionId, originalTransactionId: transactionId, appAccountToken: intent.appAccountToken, purchaseDate: Date.parse("2026-11-10T10:00:00Z") };
    await storePurchases.confirmAppleTransaction({ signedTransaction: apple.issue(bought[transactionId]) });
  }
  await storePurchases.receiveAppleNotification({ signedPayload: apple.notify("REFUND", { ...bought["2"], revocationDate: Date.parse("2026-11-20T12:00:00Z"), revocationReason: 0 }) });
  const header = "Start Date\tEnd Date\tUPC\tISRC/ISBN\tVendor Identifier\tQuantity\tPartner Share\tExtended Partner Share\tPartner Share Currency\tCustomer Price\tCustomer Currency\tCountry Of Sale";
  const report = [header, "11/01/2026\t11/30/2026\t\t\tcom.example.credits100\t1\t4.24\t4.24\tEUR\t4.99\tEUR\tIT"].join("\n");
  const november = await storePurchases.reconcileReport({ source: "app_store", environment: "sandbox", reportName: "financial_202611.txt", report, from: "2026-11-01", before: "2026-12-01" }, OPERATOR);
  assert.deepEqual([november.reconciled, november.differences], [2, []], "November's report nets the sale and its refund");
  const rows = await knex("store_purchase_ledger").orderBy("transaction_id").select("transaction_id", "report_proceeds_milli", "money_status");
  assert.deepEqual(rows.map((row) => [row.transaction_id, Number(row.report_proceeds_milli), row.money_status]),
    [["1", 4240, "reconciled"], ["2", 0, "reconciled"]]);
});

test("matchApple refuses the period's ledger rows it took before, naming the net units it takes now", () => {
  const header = "Start Date\tEnd Date\tUPC\tISRC/ISBN\tVendor Identifier\tQuantity\tPartner Share\tExtended Partner Share\tPartner Share Currency\tCustomer Price\tCustomer Currency\tCountry Of Sale";
  const totals = parseAppleFinancial([header, "11/01/2026\t11/30/2026\t\t\tcom.example.credits100\t2\t4.24\t8.48\tEUR\t4.99\tEUR\tIT"].join("\n"));
  const rows = [1, 2].map((id) => ({ id: `app_store:sandbox:${id}`, storeProductId: "com.example.credits100", refundState: null }));
  assert.throws(() => matchApple(totals, rows, "financial_202611.txt"), { name: "TypeError", message: /\[\{ storeProductId, units \}\].*unitsInPeriod\(\)/u });
  assert.deepEqual(matchApple(totals, [{ storeProductId: "com.example.credits100", units: 2 }]).differences, []);
});

test("matchGoogle names an order whose charge differs from the ledger's price, and still fills its money", () => {
  const orders = parseGoogleEarnings(GOOGLE_REPORT).filter((order) => order.orderId === "GPA.1");
  const row = { id: "google_play:sandbox:GPA.1", transactionId: "GPA.1", priceMilli: 5490, currency: "EUR", refundState: null };
  const { changes, differences } = matchGoogle(orders, [row], "earnings_202611.csv");
  assert.deepEqual(differences, [{ kind: "amount_mismatch", reference: "GPA.1", ledger: 5490, report: 4990 }]);
  assert.deepEqual(changes.map((change) => [change.id, change.priceMilli, change.moneyStatus]), [["google_play:sandbox:GPA.1", 5490, "reconciled"]],
    "the ledger's own price stays");
  assert.deepEqual(matchGoogle(orders, [{ ...row, priceMilli: 4990 }], "earnings_202611.csv").differences, [], "the same price differs in nothing");
  assert.deepEqual(matchGoogle(orders, [{ ...row, priceMilli: null }], "earnings_202611.csv").differences, [], "a price the store never stated is not compared");
});

test("matchApple names a product the ledger sold in the period that the report leaves out", () => {
  const header = "Start Date\tEnd Date\tUPC\tISRC/ISBN\tVendor Identifier\tQuantity\tPartner Share\tExtended Partner Share\tPartner Share Currency\tCustomer Price\tCustomer Currency\tCountry Of Sale";
  const totals = parseAppleFinancial([header, "11/01/2026\t11/30/2026\t\t\tcom.example.credits100\t2\t4.24\t8.48\tEUR\t4.99\tEUR\tIT"].join("\n"));
  const { matched, differences } = matchApple(totals, [
    { storeProductId: "com.example.credits100", units: 2 },
    { storeProductId: "com.example.pro.monthly", units: 3 },
    { storeProductId: "com.example.netted", units: 0 }
  ]);
  assert.deepEqual(matched, [{ productId: "com.example.credits100", share: 4240, period: "11/01/2026..11/30/2026" }]);
  assert.deepEqual(differences, [{ kind: "missing_in_report", reference: "com.example.pro.monthly", ledger: 3 }],
    "a product whose sales and refunds net to nothing is not missing");
});
