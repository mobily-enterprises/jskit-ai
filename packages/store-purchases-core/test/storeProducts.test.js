import assert from "node:assert/strict";
import test from "node:test";
import { validateStoreProducts } from "../src/shared/storeProducts.js";

const PAYMENTS = Object.freeze({ plans: { pro: { name: "Pro" } } });

/** The refusal startup gives for one product. */
function refusal(product) {
  return () => validateStoreProducts({ products: { pack: product } }, PAYMENTS);
}

test("each store product that cannot be sold stops startup, naming the product and the problem", () => {
  const cases = [
    [{ kind: "bundle", appStoreProductId: "a", grant: { credits: 1 } }, "kind must be one of subscription, consumable, nonConsumable."],
    [{ kind: "consumable", grant: { credits: 1 } }, "name its appStoreProductId, its playProductId or both."],
    [{ kind: "subscription", playProductId: "p", grant: { plan: "enterprise" } }, "grants plan \"enterprise\", which extensions.payments does not declare."],
    [{ kind: "consumable", playProductId: "p" }, "needs a grant: { plan } or { credits } (a positive whole number)."],
    [{ kind: "consumable", playProductId: "p", grant: { credits: 0 } }, "needs a grant: { plan } or { credits } (a positive whole number)."],
    [{ kind: "consumable", playProductId: "p", grant: { credits: 2.5 } }, "needs a grant: { plan } or { credits } (a positive whole number)."],
    [{ kind: "subscription", playProductId: "p", grant: { credits: 10 } }, "is a subscription, so it grants a plan."],
    [{ kind: "consumable", playProductId: "p", grant: { plan: "pro" } }, "is consumable, so it grants credits."],
    [{ kind: "consumable", playProductId: "p", grant: { credits: 10 }, commission: { app_store: 1.5 } }, "commission.app_store must be a rate from 0 to 1."],
    [{ kind: "consumable", playProductId: "p", grant: { credits: 10 }, commission: { google_play: -0.1 } }, "commission.google_play must be a rate from 0 to 1."],
    [{ kind: "consumable", playProductId: "p", grant: { credits: 10 }, commission: { google_play: "0.15" } }, "commission.google_play must be a rate from 0 to 1."]
  ];
  for (const [product, problem] of cases) {
    assert.throws(refusal(product), { message: `Store product "pack": ${problem}` }, JSON.stringify(product));
  }
});

test("a product's commission is 0.3 in each store unless it names its own, 0 and 1 included", () => {
  const { products, byStoreId } = validateStoreProducts({
    products: {
      pack: { kind: "consumable", appStoreProductId: "com.example.pack", grant: { credits: 10 } },
      own: { kind: "nonConsumable", playProductId: "own_plan", grant: { plan: "pro" }, commission: { app_store: 0, google_play: 1 } }
    }
  }, PAYMENTS);
  assert.deepEqual({ ...products.pack.commission }, { app_store: 0.3, google_play: 0.3 });
  assert.deepEqual({ ...products.own.commission }, { app_store: 0, google_play: 1 });
  assert.deepEqual({ ...products.own.grant }, { plan: "pro" });
  assert.equal(byStoreId("app_store", "com.example.pack"), products.pack);
  assert.equal(byStoreId("google_play", "own_plan"), products.own);
  assert.equal(byStoreId("google_play", "com.example.pack"), null, "a product is found only in the store that names it");
});
