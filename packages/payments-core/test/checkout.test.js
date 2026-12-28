import assert from 'node:assert/strict';
import test from 'node:test';
import { createHmac } from 'node:crypto';
import knex from 'knex';
import Stripe from 'stripe';
import { Paddle, Environment } from '@paddle/paddle-node-sdk';
import migration from '../migrations/payments_core_initial.cjs';
import { createTestPaymentStore } from './support/paymentStore.js';
import { createPaymentService } from '../src/server/service.js';
import { createPaymentCheckoutService } from '../src/server/checkout.js';
import { createStripePaymentAdapter } from '../src/server/stripe.js';
import { createPaddlePaymentAdapter } from '../src/server/paddle.js';

const scope = { applicationId: 'app', integrationId: 'billing', providerAccountId: 'acct_a', environment: 'sandbox' };
const secret = 'test-signing-secret';

test('official SDK signature verification rejects mutation and expired delivery for both providers', async () => {
  const stripeClient = new Stripe('sk_test_fixture', { maxNetworkRetries: 0 });
  const stripe = createStripePaymentAdapter({ appEnv: 'test', client: stripeClient, webhookSecret: secret, environment: 'sandbox', providerAccountId: 'acct_a', priceBindings: { pro: 'price_a' } });
  const raw = Buffer.from(JSON.stringify({ id: 'evt_a', type: 'customer.created', livemode: false, data: { object: { id: 'cus_a' } } }));
  const header = stripeClient.webhooks.generateTestHeaderString({ payload: raw.toString(), secret });
  assert.equal((await stripe.verifyEvent(raw, header)).id, 'evt_a');
  await assert.rejects(stripe.verifyEvent(Buffer.concat([raw, Buffer.from(' ')]), header), { code: 'payment_signature_invalid' });
  await assert.rejects(stripe.verifyEvent(raw, stripeClient.webhooks.generateTestHeaderString({ payload: raw.toString(), secret, timestamp: 1 })), { code: 'payment_signature_invalid' });
  await assert.rejects(stripe.verifyEvent(raw.toString(), header), { code: 'payment_signature_invalid' });
  const paddleClient = new Paddle('test-fixture', { environment: Environment.sandbox });
  const paddle = createPaddlePaymentAdapter({ client: paddleClient, webhookSecret: secret, environment: 'sandbox', priceBindings: { pro: 'pri_a' } });
  const paddleRaw = Buffer.from(JSON.stringify({ event_id: 'evt_a', event_type: 'customer.created', occurred_at: new Date().toISOString(), data: { id: 'ctm_a', email: 'test@example.com', status: 'active', marketing_consent: false, custom_data: null, import_meta: null } }));
  const signature = (ts) => `ts=${ts};h1=${createHmac('sha256', secret).update(`${ts}:${paddleRaw.toString()}`).digest('hex')}`;
  const currentSignature = signature(Math.floor(Date.now() / 1000));
  assert.equal((await paddle.verifyEvent(paddleRaw, currentSignature)).eventId, 'evt_a');
  await assert.rejects(paddle.verifyEvent(Buffer.concat([paddleRaw, Buffer.from(' ')]), currentSignature), { code: 'payment_signature_invalid' });
  await assert.rejects(paddle.verifyEvent(paddleRaw, signature(1)), { code: 'payment_signature_invalid' });
});

test('checkout authorizes before provider access, persists intent, deduplicates requests and needs explicit recovery', async () => {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true, pool: { min: 1, max: 1 } });
  await migration.up(db);
  const store = await createTestPaymentStore(db);
  let creates = 0;
  let fails = false;
  const adapter = {
    validatePlan(planId) { assert.equal(planId, 'pro'); },
    async createCustomer() { creates++; return 'cus_a'; },
    async createCheckout() {
      creates++;
      assert.equal((await store.inspect({ ...scope, subjectId: 'tenant-a' })).pendingPaymentOperation.action, 'checkout');
      if (fails) throw new Error('uncertain provider timeout');
      return { id: 'cs_a', url: 'https://checkout.stripe.com/example' };
    },
    async createPortal() { return { id: 'portal_a', url: 'https://billing.stripe.com/example' }; }
  };
  const service = createPaymentCheckoutService({ appEnv: 'test', adapter, store, payments: { inspect: async () => ({ balance: 0, features: [], subscriptions: [] }) }, merchantScope: scope, returnUrl: 'https://app.example/billing', authorize: async (actor, { subjectId }) => actor === subjectId });
  const input = { actor: 'tenant-a', subjectId: 'tenant-a', email: 'tenant@example.com', planId: 'pro', requestId: 'request-1' };
  try {
    await assert.rejects(service.checkout({ ...input, actor: 'tenant-b' }), { code: 'payment_forbidden' });
    assert.equal(creates, 0);
    await assert.rejects(service.reconcilePending({ actor: 'tenant-b', subjectId: 'tenant-a', inspectProvider: async () => { assert.fail('denied recovery cannot inspect the provider'); } }), { code: 'payment_forbidden' });
    assert.equal((await db('payment_accounts')).length, 0, 'denied operations create no account state');
    await assert.rejects(service.account({ actor: 'tenant-b', subjectId: 'tenant-a' }), { code: 'payment_forbidden' });
    assert.deepEqual(await service.account({ actor: 'tenant-a', subjectId: 'tenant-a' }), { balance: 0, features: [], subscriptions: [], hasCustomer: false });
    assert.equal((await service.checkout(input)).id, 'cs_a');
    assert.equal((await service.checkout(input)).id, 'cs_a');
    assert.equal(creates, 2);
    assert.equal((await service.account({ actor: 'tenant-a', subjectId: 'tenant-a' })).hasCustomer, true);
    assert.equal(await store.resolveCustomer(scope, 'cus_a'), 'tenant-a');
    await assert.rejects(service.portal({ actor: 'tenant-b', subjectId: 'tenant-a' }), { code: 'payment_forbidden' });
    fails = true;
    await assert.rejects(service.checkout({ ...input, requestId: 'request-2' }), { code: 'payment_operation_uncertain' });
    await assert.rejects(service.checkout({ ...input, requestId: 'request-2' }), { code: 'payment_operation_uncertain' });
    assert.equal(creates, 3);
    await assert.rejects(service.reconcilePending({ actor: 'tenant-a', subjectId: 'tenant-a', inspectProvider: async () => ({}) }), { code: 'payment_reconciliation_required' });
    await service.reconcilePending({ actor: 'tenant-a', subjectId: 'tenant-a', inspectProvider: async () => ({ result: { id: 'cs_recovered', url: 'https://checkout.stripe.com/recovered' } }) });
    assert.equal((await service.checkout({ ...input, requestId: 'request-2' })).id, 'cs_recovered');
    // Provider evidence that the lost request created nothing clears it, and the same request may be sent again.
    await assert.rejects(service.checkout({ ...input, requestId: 'request-4' }), { code: 'payment_operation_uncertain' });
    assert.equal(creates, 4);
    let inspected = null;
    assert.deepEqual(await service.reconcilePending({ actor: 'tenant-a', subjectId: 'tenant-a', inspectProvider: async (pending) => {
      inspected = pending;
      return { confirmedNotCreated: true };
    } }), { pending: false, retryAllowed: true });
    assert.deepEqual([inspected.action, inspected.requestId, inspected.planId], ['checkout', 'request-4', 'pro']);
    assert.equal((await store.inspect({ ...scope, subjectId: 'tenant-a' })).pendingPaymentOperation, undefined);
    assert.deepEqual(await service.reconcilePending({ actor: 'tenant-a', subjectId: 'tenant-a', inspectProvider: async () => assert.fail('nothing is pending') }), { pending: false });
    fails = false;
    assert.equal((await service.checkout({ ...input, requestId: 'request-4' })).id, 'cs_a', 'the retry asks the provider again');
    assert.equal(creates, 5);
    await store.withAccount({ ...scope, subjectId: 'tenant-a' }, async (tx) => {
      tx.state.subscriptions.sub_a = { id: 'sub_a', status: 'past_due', planId: 'pro', periodEnd: 0 };
    });
    await assert.rejects(service.checkout({ ...input, requestId: 'request-3' }), { code: 'payment_subscription_exists' });
    // A lost response can still be recovered using its original intent identity.
    assert.equal((await service.checkout(input)).id, 'cs_a');
    assert.equal(creates, 5);
  } finally { await db.destroy(); }
});

test('Stripe reconciliation loads current subscription and validates invoice account, quantity and price', async () => {
  const subscription = { id: 'sub_a', customer: 'cus_a', livemode: false, status: 'active', items: { has_more: false, data: [{ quantity: 1, price: { id: 'price_a' }, current_period_end: 20000 }] } };
  const invoice = { id: 'in_a', customer: 'cus_a', livemode: false, status: 'paid', billing_reason: 'subscription_cycle', parent: { subscription_details: { subscription: 'sub_a' } }, lines: { has_more: false, data: [{ quantity: 1, parent: { subscription_item_details: { proration: false } }, pricing: { price_details: { price: 'price_a' } }, period: { end: 20000 } }] } };
  const client = { accounts: { retrieve: async () => ({ id: 'acct_a' }) }, balance: { retrieve: async () => ({ livemode: false }) }, subscriptions: { retrieve: async () => subscription }, invoices: { retrieve: async () => invoice } };
  const adapter = createStripePaymentAdapter({ appEnv: 'test', client, webhookSecret: secret, environment: 'sandbox', providerAccountId: 'acct_a', priceBindings: { pro: 'price_a' } });
  const event = { type: 'invoice.paid', data: { object: { id: 'in_a' } } };
  assert.equal((await adapter.loadEvent(event)).renewal.planId, 'pro');
  invoice.status = 'open';
  subscription.status = 'past_due';
  event.type = 'invoice.payment_failed';
  const failed = await adapter.loadEvent(event);
  assert.equal(failed.subscription.status, 'past_due');
  assert.equal(failed.renewal, undefined);
  // A delayed failure delivery reads current provider state after recovery.
  invoice.status = 'paid';
  subscription.status = 'active';
  assert.equal((await adapter.loadEvent(event)).renewal.id, 'in_a');
  subscription.status = 'canceled';
  assert.equal((await adapter.loadEvent(event)).subscription.status, 'canceled');
  invoice.billing_reason = 'subscription_update';
  assert.equal((await adapter.loadEvent(event)).renewal, undefined);
  invoice.customer = 'cus_other';
  await assert.rejects(adapter.loadEvent(event), { code: 'payment_provider_result_invalid' });
});

test('signed standalone Stripe invoices are ignored before customer lookup; malformed and tampered events fail', async () => {
  const client = new Stripe('sk_test_fixture', { maxNetworkRetries: 0 });
  const adapter = createStripePaymentAdapter({ appEnv: 'test', client, webhookSecret: secret, environment: 'sandbox', providerAccountId: 'acct_a', priceBindings: {} });
  let reconciliations = 0;
  const service = createPaymentCheckoutService({ appEnv: 'test', adapter, merchantScope: scope, returnUrl: 'https://app.example/billing', authorize: async () => false,
    payments: { async reconcileEvent() { reconciliations++; } } });
  const event = { id: 'evt_oneoff', type: 'invoice.paid', livemode: false, data: { object: { id: 'in_oneoff', customer: 'cus_unrelated', parent: null } } };
  const rawBody = Buffer.from(JSON.stringify(event));
  const signature = client.webhooks.generateTestHeaderString({ payload: rawBody.toString(), secret });
  assert.deepEqual(await service.webhook({ rawBody, signature }), { ignored: true });
  assert.equal(reconciliations, 0);
  await assert.rejects(service.webhook({ rawBody: Buffer.concat([rawBody, Buffer.from(' ')]), signature }), { code: 'payment_signature_invalid' });
  delete event.data.object.parent;
  assert.throws(() => adapter.eventIdentity(event), { code: 'payment_provider_result_invalid' });
  event.type = 'invoice.payment_failed';
  event.data.object.parent = { subscription_details: { subscription: 'sub_a' } };
  assert.deepEqual(adapter.eventIdentity(event), { eventId: 'evt_oneoff', customerId: 'cus_unrelated' });
});

test('Paddle event identity separates standalone transactions from subscription updates', () => {
  const adapter = createPaddlePaymentAdapter({ client: {}, webhookSecret: secret, environment: 'sandbox', priceBindings: {} });
  const event = { eventId: 'evt_a', eventType: 'transaction.completed', data: { subscriptionId: null, customerId: 'ctm_a' } };
  assert.equal(adapter.eventIdentity(event), null);
  delete event.data.subscriptionId;
  assert.throws(() => adapter.eventIdentity(event), { code: 'payment_provider_result_invalid' });
  event.data.subscriptionId = 'sub_a';
  assert.deepEqual(adapter.eventIdentity(event), { eventId: 'evt_a', customerId: 'ctm_a' });
  event.eventType = 'subscription.past_due';
  assert.deepEqual(adapter.eventIdentity(event), { eventId: 'evt_a', customerId: 'ctm_a' });
  event.eventType = 'customer.created';
  assert.equal(adapter.eventIdentity(event), null);
});

test('Paddle reconciliation uses current status and grants only qualifying completed renewals', async () => {
  const subscription = { id: 'sub_a', customerId: 'ctm_a', status: 'active', items: [{ quantity: 1, price: { id: 'pri_a' } }], currentBillingPeriod: { endsAt: '2030-01-01T00:00:00Z' } };
  const transaction = { id: 'txn_a', customerId: 'ctm_a', subscriptionId: 'sub_a', status: 'completed', origin: 'subscription_recurring', items: [{ quantity: 1, price: { id: 'pri_a' }, proration: null }], billingPeriod: { endsAt: '2030-01-01T00:00:00Z' } };
  const client = { subscriptions: { get: async () => subscription }, transactions: { get: async () => transaction } };
  const adapter = createPaddlePaymentAdapter({ client, webhookSecret: secret, environment: 'sandbox', priceBindings: { pro: 'pri_a' } });
  const event = { eventType: 'transaction.completed', data: { id: 'txn_a' } };
  assert.equal((await adapter.loadEvent(event)).renewal.id, 'txn_a');
  transaction.origin = 'subscription_update';
  assert.equal((await adapter.loadEvent(event)).renewal, undefined);
  subscription.status = 'paused';
  subscription.currentBillingPeriod = null;
  const paused = await adapter.loadEvent({ eventType: 'subscription.updated', data: { id: 'sub_a' } });
  assert.equal(paused.subscription.status, 'paused');
  assert.equal(paused.subscription.periodEnd, 0);
  assert.equal(paused.renewal, undefined);
  transaction.customerId = 'ctm_other';
  await assert.rejects(adapter.loadEvent(event), { code: 'payment_provider_result_invalid' });
});


test('signed subscription lifecycle updates app access without crossing subjects or environments', async () => {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true, pool: { min: 1, max: 1 } });
  await migration.up(db);
  const store = await createTestPaymentStore(db);
  const stripeSdk = new Stripe('sk_test_fixture', { maxNetworkRetries: 0 });
  const paddleSdk = new Paddle('test-fixture', { environment: Environment.sandbox });
  try {
    for (const provider of ['stripe', 'paddle']) {
      const merchant = { ...scope, applicationId: provider };
      const subject = { ...merchant, subjectId: 'tenant-a' };
      let now = Date.parse('2030-01-01T00:00:00Z');
      const end = Date.parse('2030-02-01T00:00:00Z');
      let status = 'active';
      let customerId = 'customer_a';
      let loads = 0;
      const payments = createPaymentService({ store, clock: () => now, configuration: {
        environments: { sandbox: { integrationId: merchant.integrationId, providerAccountId: merchant.providerAccountId } },
        plans: { pro: { features: ['export'], renewalCredits: 100 } }
      } });
      const adapter = provider === 'stripe'
        ? createStripePaymentAdapter({ appEnv: 'test', webhookSecret: secret, environment: 'sandbox', providerAccountId: 'acct_a', priceBindings: { pro: 'price_a' }, client: {
          webhooks: stripeSdk.webhooks,
          accounts: { retrieve: async () => ({ id: 'acct_a' }) }, balance: { retrieve: async () => ({ livemode: false }) },
          subscriptions: { retrieve: async () => { loads++; return { id: 'sub_a', customer: customerId, livemode: false, status, items: { has_more: false, data: [{ quantity: 1, price: { id: 'price_a' }, current_period_end: end / 1000 }] } }; } }
        } })
        : createPaddlePaymentAdapter({ webhookSecret: secret, environment: 'sandbox', priceBindings: { pro: 'pri_a' }, client: {
          webhooks: paddleSdk.webhooks,
          subscriptions: { get: async () => { loads++; return { id: 'sub_a', customerId, status, items: [{ quantity: 1, price: { id: 'pri_a' } }], currentBillingPeriod: { endsAt: new Date(end).toISOString() } }; } }
        } });
      const checkout = createPaymentCheckoutService({ appEnv: 'test', adapter, store, payments, merchantScope: merchant, returnUrl: 'https://app.example/billing', authorize: async () => false });
      await store.bindCustomer(merchant, 'customer_a', 'tenant-a');
      const deliver = async (id, eventCustomer = 'customer_a') => {
        const payload = provider === 'stripe'
          ? { id, type: 'customer.subscription.updated', livemode: false, data: { object: { id: 'sub_a', customer: eventCustomer } } }
          : { event_id: id, event_type: 'subscription.updated', occurred_at: new Date().toISOString(), data: { id: 'sub_a', customer_id: eventCustomer, billing_cycle: { interval: 'month', frequency: 1 }, items: [] } };
        const rawBody = Buffer.from(JSON.stringify(payload));
        const ts = Math.floor(Date.now() / 1000);
        const signature = provider === 'stripe'
          ? stripeSdk.webhooks.generateTestHeaderString({ payload: rawBody.toString(), secret })
          : `ts=${ts};h1=${createHmac('sha256', secret).update(`${ts}:${rawBody.toString()}`).digest('hex')}`;
        return checkout.webhook({ rawBody, signature });
      };
      for (const [index, next] of ['active', 'past_due', 'active', 'paused', 'canceled'].entries()) {
        status = next;
        await deliver(`event_${index}`);
        const state = await payments.inspect(subject);
        assert.deepEqual(state.features, next === 'active' ? ['export'] : [], `${provider}: ${next}`);
        assert.equal(state.balance, 0, 'a subscription event alone never grants renewal credits');
        assert.equal((await payments.inspect({ ...subject, subjectId: 'tenant-b' })).subscriptions.length, 0);
        assert.equal((await store.inspect({ ...subject, environment: 'live' })).subscriptions.sub_a, undefined);
      }
      const previousLoads = loads;
      assert.equal((await deliver('event_4')).duplicate, true);
      assert.equal(loads, previousLoads, 'duplicate delivery does not call the provider again');
      customerId = 'customer_other';
      await assert.rejects(deliver('event_foreign'), { code: 'payment_provider_result_invalid' });
      assert.equal((await payments.inspect(subject)).subscriptions[0].status, 'canceled');
      customerId = 'customer_a';
      status = 'active';
      await deliver('event_foreign'); // failed verification must not commit a receipt
      await payments.requireFeature(subject, 'export');
      now = end;
      await assert.rejects(payments.requireFeature(subject, 'export'), { code: 'payment_feature_required' });
      await assert.rejects(deliver('event_unbound', 'customer_unbound'), { code: 'payment_customer_unbound' });
    }
  } finally { await db.destroy(); }
});

test('only production takes real payments: staging, development and test refuse live checkout and billing before any provider write', async () => {
  const live = { ...scope, environment: 'live' };
  const adapter = {
    validatePlan() {},
    async createCustomer() { assert.fail('outside production nothing creates a live customer'); },
    async createCheckout() { assert.fail('outside production nothing starts a live checkout'); },
    async createPortal() { assert.fail('outside production nothing opens a live billing session'); }
  };
  const store = { async withAccount(_scope, run) { return run({ state: {} }); } };
  const options = { adapter, store, payments: {}, merchantScope: live, returnUrl: 'https://app.example/billing', authorize: async () => true };
  const input = { actor: 'tenant-a', subjectId: 'tenant-a', email: 'tenant@example.com', planId: 'pro', requestId: 'request-1' };
  for (const appEnv of ['staging', 'development', 'test']) {
    const service = createPaymentCheckoutService({ ...options, appEnv });
    await assert.rejects(service.checkout(input), {
      code: 'payment_sandbox_only', statusCode: 409, message: 'Only production takes real payments: use the sandbox payment environment.'
    }, appEnv);
    await assert.rejects(service.portal(input), { code: 'payment_sandbox_only' }, appEnv);
  }
  // Production passes the gate: here the next refusal is the missing billing account.
  await assert.rejects(createPaymentCheckoutService({ ...options, appEnv: 'production' }).portal(input), { code: 'payment_customer_missing' });
  // The sandbox works in staging: the same gate lets it through to the missing billing account.
  await assert.rejects(createPaymentCheckoutService({ ...options, merchantScope: scope, appEnv: 'staging' }).portal(input), { code: 'payment_customer_missing' });
  for (const appEnv of [undefined, 'live', 'Production']) {
    assert.throws(() => createPaymentCheckoutService({ ...options, appEnv }), {
      name: 'TypeError', message: "Supply appEnv, the application's APP_ENV: appEnvironment(env)."
    });
  }
});

test('a plain-http return URL is taken on any loopback address, and refused on a DNS name that only starts with 127.', () => {
  const options = { appEnv: 'development', adapter: {}, store: {}, payments: {}, merchantScope: scope, authorize: async () => true };
  for (const returnUrl of ['http://127.0.0.2:3000/billing', 'http://app.localhost:3000/billing', 'http://[::1]:3000/billing']) {
    assert.doesNotThrow(() => createPaymentCheckoutService({ ...options, returnUrl }), returnUrl);
  }
  assert.throws(() => createPaymentCheckoutService({ ...options, returnUrl: 'http://127.attacker.example/billing' }), {
    name: 'TypeError', message: 'Configure an HTTPS application return/checkout URL (HTTP is allowed only for local development).'
  });
});

test('Paddle publishes a product only with a tax category, and sends it with the product', async () => {
  const created = [];
  const client = { products: { create: async (input) => { created.push(input); return { id: 'pro_a', name: input.name }; } } };
  const untaxed = createPaddlePaymentAdapter({ client, webhookSecret: secret, environment: 'sandbox', priceBindings: {} });
  await assert.rejects(untaxed.createProduct({ name: 'Pro', requestId: 'r1' }), {
    name: 'PaymentError', code: 'payment_configuration_invalid', statusCode: 422,
    message: "Set the application's Paddle product tax category before publishing.", messageCode: 'payments.configuration.taxCategoryUnpublishable'
  });
  assert.deepEqual(created, [], 'nothing reaches Paddle');
  const taxed = createPaddlePaymentAdapter({ client, webhookSecret: secret, environment: 'sandbox', priceBindings: {}, taxCategory: 'saas' });
  assert.deepEqual(await taxed.createProduct({ name: 'Pro', requestId: 'r2' }), { id: 'pro_a', name: 'Pro' });
  assert.deepEqual(created, [{ name: 'Pro', taxCategory: 'saas' }]);
});

test('a subscription on a retired price resolves to the plan its historical binding names; an unknown price is refused', async () => {
  const subscription = { id: 'sub_a', customer: 'cus_a', livemode: false, status: 'active', items: { has_more: false, data: [{ quantity: 1, price: { id: 'price_2024' }, current_period_end: 20000 }] } };
  const client = { accounts: { retrieve: async () => ({ id: 'acct_a' }) }, balance: { retrieve: async () => ({ livemode: false }) }, subscriptions: { retrieve: async () => subscription } };
  const options = { appEnv: 'test', client, webhookSecret: secret, environment: 'sandbox', providerAccountId: 'acct_a', priceBindings: { pro: 'price_2026' } };
  const event = { type: 'customer.subscription.updated', data: { object: { id: 'sub_a' } } };
  const stripe = createStripePaymentAdapter({ ...options, historicalPriceBindings: { price_2024: 'pro' } });
  assert.deepEqual((await stripe.loadEvent(event)).subscription, { id: 'sub_a', status: 'active', planId: 'pro', periodEnd: 20000000 });
  await assert.rejects(createStripePaymentAdapter(options).loadEvent(event), { code: 'payment_provider_result_invalid', messageCode: 'payments.provider.checkAccount' });

  const paddleSubscription = { id: 'sub_a', customerId: 'ctm_a', status: 'active', items: [{ quantity: 1, price: { id: 'pri_2024' } }], currentBillingPeriod: { endsAt: '2030-01-01T00:00:00Z' } };
  const paddleOptions = { client: { subscriptions: { get: async () => paddleSubscription } }, webhookSecret: secret, environment: 'sandbox', priceBindings: { pro: 'pri_2026' } };
  const paddleEvent = { eventType: 'subscription.updated', data: { id: 'sub_a' } };
  assert.equal((await createPaddlePaymentAdapter({ ...paddleOptions, historicalPriceBindings: { pri_2024: 'pro' } }).loadEvent(paddleEvent)).subscription.planId, 'pro');
  await assert.rejects(createPaddlePaymentAdapter(paddleOptions).loadEvent(paddleEvent), { code: 'payment_provider_result_invalid', messageCode: 'payments.provider.checkAccount' });
});

test('the Stripe adapter refuses a price, a Checkout session or a top-up session of a shape it does not take', async () => {
  const price = { id: 'price_a', product: 'prod_a', unit_amount: 1200, currency: 'usd', recurring: { interval: 'month', interval_count: 1 }, billing_scheme: 'per_unit', active: true };
  let session = {};
  const client = {
    accounts: { retrieve: async () => ({ id: 'acct_a' }) }, balance: { retrieve: async () => ({ livemode: false }) },
    prices: { retrieve: async () => structuredClone(price) },
    checkout: { sessions: { create: async () => structuredClone(session), retrieve: async () => structuredClone(session) } }
  };
  const adapter = createStripePaymentAdapter({ appEnv: 'test', client, webhookSecret: secret, environment: 'sandbox', providerAccountId: 'acct_a', priceBindings: { pro: 'price_a' } });
  const checkAccount = { code: 'payment_provider_result_invalid', statusCode: 502, messageCode: 'payments.provider.checkAccount' };
  const topUpSession = { code: 'payment_provider_result_invalid', statusCode: 502, messageCode: 'payments.provider.topUpSession', message: "Check the Stripe account and the top-up's Checkout session." };

  assert.deepEqual(await adapter.readPrice('price_a'), { id: 'price_a', productId: 'prod_a', amount: 1200, currency: 'USD', interval: 'month', active: true });
  price.recurring.interval_count = 3;
  await assert.rejects(adapter.readPrice('price_a'), checkAccount, 'a price billed every three months');
  price.recurring.interval_count = 1;
  price.billing_scheme = 'tiered';
  await assert.rejects(adapter.readPrice('price_a'), checkAccount, 'a tiered price');

  session = { id: 'cs_a' };
  await assert.rejects(adapter.createCheckout({ customerId: 'cus_a', planId: 'pro', returnUrl: 'https://app.example/billing', requestId: 'r1' }), checkAccount, 'a Checkout session without a page');
  session = { id: 'cs_a', url: 'https://checkout.stripe.com/a' };
  assert.deepEqual(await adapter.createCheckout({ customerId: 'cus_a', planId: 'pro', returnUrl: 'https://app.example/billing', requestId: 'r1' }), session);

  const topUp = { topUpId: 'a'.repeat(64), amount: 500, currency: 'USD', name: 'Credits', description: null, email: null, returnUrl: 'https://app.example/credits', requestId: 'r2' };
  session = { id: 'cs_b' };
  await assert.rejects(adapter.createTopUpCheckout(topUp), topUpSession, 'a top-up session without a page');

  const paid = { object: 'checkout.session', id: 'cs_b', mode: 'payment', livemode: false, status: 'complete', payment_status: 'paid',
    client_reference_id: 'a'.repeat(64), amount_total: 500, currency: 'usd', payment_intent: { id: 'pi_a' } };
  session = paid;
  assert.deepEqual(await adapter.retrieveTopUpCheckout('cs_b'), { topUpId: 'a'.repeat(64), sessionId: 'cs_b', outcome: 'paid', amount: 500, currency: 'USD', paymentIntentId: 'pi_a' });
  for (const [change, why] of [
    [{ mode: 'subscription' }, 'a subscription session'],
    [{ livemode: true }, 'a live session on a sandbox merchant'],
    [{ status: 'open', payment_status: 'paid' }, 'a status Stripe gives no top-up'],
    [{ object: 'payment_intent' }, 'another object'],
    [{ id: 7 }, 'a session without an id']
  ]) {
    session = { ...paid, ...change };
    await assert.rejects(adapter.retrieveTopUpCheckout('cs_b'), topUpSession, why);
  }
});
