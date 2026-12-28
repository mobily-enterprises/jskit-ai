import assert from "node:assert/strict";
import test from "node:test";
import { normalizeCrudNamespace, requireCrudNamespace, resolveCrudRecordChangedEvent } from "../src/shared/crudNamespaceSupport.js";

test("normalizeCrudNamespace folds case and runs of other characters into single dashes, trimmed", () => {
  assert.equal(normalizeCrudNamespace("Address Book"), "address-book");
  assert.equal(normalizeCrudNamespace("  --Customer__Orders!!2026--  "), "customer-orders-2026");
  assert.equal(normalizeCrudNamespace("pets"), "pets");
  assert.equal(normalizeCrudNamespace(null), "");
});

test("requireCrudNamespace answers the folded namespace and refuses one that folds to nothing, naming its caller", () => {
  assert.equal(requireCrudNamespace("Address Book"), "address-book");
  assert.throws(() => requireCrudNamespace("!!!"), { name: "TypeError", message: "requireCrudNamespace requires a non-empty namespace." });
  assert.throws(() => requireCrudNamespace("", { context: "defineCrud" }), { name: "TypeError", message: "defineCrud requires a non-empty namespace." });
});

test("resolveCrudRecordChangedEvent names the namespace's record.changed event with underscores", () => {
  assert.equal(resolveCrudRecordChangedEvent("Address Book"), "address_book.record.changed");
  assert.equal(resolveCrudRecordChangedEvent("customer--orders"), "customer_orders.record.changed");
  assert.throws(() => resolveCrudRecordChangedEvent(" - "), {
    name: "TypeError",
    message: "resolveCrudRecordChangedEvent requires a non-empty namespace."
  });
});
