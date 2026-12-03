import assert from "node:assert/strict";
import test from "node:test";
import knex from "knex";
import migration from "../migrations/payments_core_initial.cjs";
import { createTestPaymentStore } from "./support/paymentStore.js";
import { createPaymentService } from "../src/server/service.js";
import { validatePaymentConfiguration } from "../src/shared/configuration.js";

const document = {
  integrations: { billing: { provider: "stripe", accountMode: "shared", authentication: { method: "api-key", secretRef: "env:STRIPE_KEY" } } },
  extensions: { payments: {
    version: 1,
    environments: { sandbox: { integrationId: "billing", providerAccountId: "acct_test", webhookSecretRef: "env:STRIPE_WEBHOOK_SECRET", returnUrlRef: "env:APP_URL" } },
    plans: { pro: { name: "Pro", amount: 1200, currency: "USD", interval: "month", features: ["export"], renewalCredits: 100 } }
  } }
};
const scope = { applicationId: "app", integrationId: "billing", providerAccountId: "acct_test", environment: "sandbox", subjectId: "tenant-a" };

async function startService(t) {
  const db = knex({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true, pool: { min: 1, max: 1 } });
  t.after(() => db.destroy());
  await migration.up(db);
  let now = 1000;
  const service = createPaymentService({ store: await createTestPaymentStore(db), configuration: validatePaymentConfiguration(document), clock: () => now });
  return { service, setNow: (value) => { now = value; } };
}

test("taking a grant back removes what is left, takes the spent part from other credits, then leaves a deficit", async (t) => {
  const { service } = await startService(t);
  await service.grantCredits(scope, { reference: "store:app_store:t1", units: 100, expiresAt: null });
  await service.grantCredits(scope, { reference: "web:topup-1", units: 20, expiresAt: null });
  await service.debitCredits(scope, { reference: "use-1", units: 90 });
  assert.equal((await service.inspect(scope)).balance, 30);

  const revoked = await service.revokeGrant(scope, { reference: "store:app_store:t1" });
  assert.deepEqual({ ...revoked, duplicate: undefined }, { revoked: 100, removed: 10, deficit: 70, balance: -70, duplicate: undefined });
  assert.equal(revoked.duplicate, false);
  assert.equal((await service.inspect(scope)).balance, -70, "the balance shows the deficit as negative");
  assert.equal((await service.revokeGrant(scope, { reference: "store:app_store:t1" })).duplicate, true, "taken back once");
  await assert.rejects(service.debitCredits(scope, { reference: "use-2", units: 1 }), { code: "payment_insufficient_credits" });

  await service.grantCredits(scope, { reference: "web:topup-2", units: 80, expiresAt: null });
  assert.equal((await service.inspect(scope)).balance, 10, "a later grant pays the deficit off first");
  await assert.rejects(service.revokeGrant(scope, { reference: "never-granted" }), { code: "payment_grant_missing" });
});

test("a store subscription grants its plan's features while active or in grace, and none once expired or revoked", async (t) => {
  const { service } = await startService(t);
  const subscription = { id: "app_store:orig-1", planId: "pro", status: "active", periodEnd: 5000, reference: "store-event-1" };
  assert.equal((await service.applyStoreSubscription(scope, subscription)).duplicate, false);
  assert.deepEqual((await service.inspect(scope)).features, ["export"]);
  await service.applyStoreSubscription(scope, { ...subscription, status: "grace", periodEnd: 6000, reference: "store-event-2" });
  assert.deepEqual((await service.inspect(scope)).features, ["export"], "billing grace keeps access");
  await service.applyStoreSubscription(scope, { ...subscription, status: "revoked", reference: "store-event-3" });
  assert.deepEqual((await service.inspect(scope)).features, []);
  await assert.rejects(service.applyStoreSubscription(scope, { ...subscription, planId: "unknown", reference: "store-event-4" }), { code: "payment_provider_result_invalid" });
});
