import { createRequire } from "node:module";
import { createPackageTestKnex, startTestFeatures } from "@jskit-ai/resource-runtime/test";
import { defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { createPaymentService } from "@jskit-ai/payments-core/server";
import { PaymentStoreFeature } from "@jskit-ai/payments-core/server/storage";
import { validatePaymentConfiguration } from "@jskit-ai/payments-core/shared";
import { StorePurchasesFeature } from "../../src/server/StorePurchasesFeature.js";

const require = createRequire(import.meta.url);
const MIGRATIONS = [
  require("../../../payments-core/migrations/payments_core_initial.cjs"),
  require("../../migrations/store_purchases_intents.cjs"),
  require("../../migrations/store_purchases_ledger.cjs"),
  require("../../migrations/store_purchases_ledger_refunds.cjs")
];

const PAYMENTS = {
  integrations: { billing: { provider: "stripe", accountMode: "shared", authentication: { method: "api-key", secretRef: "env:STRIPE_KEY" } },
    production: { provider: "stripe", accountMode: "shared", authentication: { method: "api-key", secretRef: "env:STRIPE_LIVE_KEY" } } },
  extensions: { payments: {
    version: 1,
    environments: {
      sandbox: { integrationId: "billing", providerAccountId: "acct_test", webhookSecretRef: "env:WEBHOOK", returnUrlRef: "env:APP_URL" },
      live: { integrationId: "production", providerAccountId: "acct_live", webhookSecretRef: "env:LIVE_WEBHOOK", returnUrlRef: "env:APP_URL" }
    },
    plans: { pro: { name: "Pro", amount: 1200, currency: "USD", interval: "month", features: ["export"], renewalCredits: 100 } }
  } }
};

// A credit pack sold on the web as top-up "credits-100" grants 100 credits; its store products grant the same.
const PRODUCTS = {
  version: 1,
  products: {
    "credits-100": { kind: "consumable", appStoreProductId: "com.example.credits100", playProductId: "credits_100", grant: { credits: 100 }, commission: { app_store: 0.15, google_play: 0.15 } },
    "pro-monthly": { kind: "subscription", appStoreProductId: "com.example.pro.monthly", playProductId: "pro_monthly", grant: { plan: "pro" } }
  }
};

const MERCHANTS = {
  sandbox: { applicationId: "app", integrationId: "billing", providerAccountId: "acct_test", environment: "sandbox" },
  live: { applicationId: "app", integrationId: "production", providerAccountId: "acct_live", environment: "live" }
};

/** A logger that keeps what it warns. */
function recordingLogger() {
  const warnings = [];
  return { warnings, debug() {}, info() {}, warn: (fields, message) => warnings.push({ fields, message }), error() {}, child() { return this; } };
}

/**
 * StorePurchasesFeature with payments-core's real store and service on the test's database, the application's
 * billing slot (whose `authorize` lets each person buy for "own-<id>" and for "team", and user 3 reconcile), and a recorder of the events it
 * publishes. `stores` replaces the App Store and Play clients the feature builds from settings.
 * @param {import("node:test").TestContext} t
 * @param {{ env?: Record<string, string>, people?: number }} [options]
 */
async function startStore(t, { env = { APP_ENV: "test" }, people = 3, stores = { apple: null, google: null } } = {}) {
  const knex = await createPackageTestKnex(t, { environment: process.env });
  await knex.schema.createTable("users", (table) => table.bigIncrements("id").unsigned().primary());
  await knex("users").insert(Array.from({ length: people }, (_, index) => ({ id: index + 1 })));
  for (const migration of MIGRATIONS) await migration.up(knex);
  const configuration = validatePaymentConfiguration(PAYMENTS);
  const published = [];
  const billing = defineProvider({
    id: "test.store-purchases.billing",
    requires: { store: "payments.store" },
    provides: { billing: "store-purchases.billing" },
    setup: ({ store }) => ({
      billing: {
        payments: createPaymentService({ store, configuration }),
        configuration,
        products: PRODUCTS,
        merchantScope: (environment) => MERCHANTS[environment],
        authorize: (actor, { subjectId, action }) => Boolean(actor) && (action === "reconcile"
          ? actor.id === "3"
          : action === "checkout" && (subjectId === `own-${actor.id}` || subjectId === "team"))
      }
    })
  });
  const recorder = defineProvider({
    id: "test.store-purchases.events",
    requires: { events: "runtime.events" },
    setup({ events }) {
      events.register({ id: "test.store-purchases.recorder", matches: (event) => event.type.startsWith("storePurchases."), handle: (event) => published.push(event) });
      return {};
    }
  });
  const logger = recordingLogger();
  // The routes the feature registers on runtime.http, as the router receives them.
  const routes = [];
  const router = { register: (method, path, route, handler) => routes.push({ ...route, method, path, handler }) };
  const started = await startTestFeatures({
    knex,
    features: [PaymentStoreFeature, billing, recorder, StorePurchasesFeature],
    requires: { storePurchases: "store-purchases.core", billing: "store-purchases.billing" },
    inputs: { "runtime.env": env, "runtime.http": { router }, "store-purchases.stores": stores },
    logger
  });
  t.after(() => started.stop());
  const { storePurchases, billing: slot } = started.capabilities;
  return {
    knex,
    storePurchases,
    published,
    logger,
    routes,
    balance: async (subjectId, environment = "sandbox") => (await slot.payments.inspect({ ...MERCHANTS[environment], subjectId })).balance,
    features: async (subjectId, environment = "sandbox") => (await slot.payments.inspect({ ...MERCHANTS[environment], subjectId })).features,
    payments: slot.payments,
    merchant: MERCHANTS
  };
}

/** A signed-in person's handle options. */
function as(userId) {
  const id = String(userId);
  return { context: { actor: { id }, visibilityContext: { visibility: "user", scopeOwnerId: id, userId: id } } };
}

export { PRODUCTS, as, startStore };
