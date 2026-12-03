import assert from "node:assert/strict";
import test from "node:test";
import { as, startStore } from "./support/storeHarness.js";

test("a person may start a purchase only for an account the web checkout lets them buy for, and only of a known product", async (t) => {
  const { storePurchases, knex } = await startStore(t);
  assert.deepEqual((await storePurchases.listProducts()).map((product) => [product.id, product.kind, product.appStoreProductId, product.playProductId]),
    [["credits-100", "consumable", "com.example.credits100", "credits_100"], ["pro-monthly", "subscription", "com.example.pro.monthly", "pro_monthly"]]);
  const intent = await storePurchases.createIntent({ productId: "credits-100", subjectId: "own-1" }, as(1));
  assert.match(intent.appAccountToken, /^[0-9a-f-]{36}$/u, "a UUID, as Apple's appAccountToken requires");
  assert.equal(intent.obfuscatedAccountId, intent.appAccountToken);
  assert.ok(await storePurchases.createIntent({ productId: "credits-100", subjectId: "team" }, as(2)), "an account the rule allows");

  await assert.rejects(storePurchases.createIntent({ productId: "credits-100", subjectId: "own-2" }, as(1)),
    { statusCode: 403, code: "storePurchases.intent.forbidden" }, "another person's account");
  await assert.rejects(storePurchases.createIntent({ productId: "credits-100", subjectId: "own-1" }, { context: {} }),
    { statusCode: 403 }, "signed out");
  await assert.rejects(storePurchases.createIntent({ productId: "gold-bars", subjectId: "own-1" }, as(1)),
    { statusCode: 404, code: "storePurchases.product.unknown" });
  const rows = await knex("store_purchase_intents").select("user_id", "subject_id", "product_id");
  assert.deepEqual(rows.map((row) => [Number(row.user_id), row.subject_id, row.product_id]), [[1, "own-1", "credits-100"], [2, "team", "credits-100"]]);
});
