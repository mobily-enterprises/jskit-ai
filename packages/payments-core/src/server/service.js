import { PaymentError, fingerprint } from "./errors.js";

const fail = (code, message, status, options) => { throw new PaymentError(code, message, status, options); };
function reference(value) {
  if (typeof value !== "string" || !value || value.length > 150 || ["__proto__", "constructor", "prototype"].includes(value)) fail("payment_input_invalid", "Use a nonempty business reference of at most 150 characters.", 422, { messageCode: "payments.input.reference" });
  return value;
}
function units(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 1e9) fail("payment_input_invalid", "Use a positive integer credit quantity, at most one billion.", 422, { messageCode: "payments.input.creditQuantity" });
  return value;
}
function timestamp(value) {
  if (!Number.isSafeInteger(value) || value < 0) fail("payment_input_invalid", "Use an integer UTC timestamp in milliseconds.", 422, { messageCode: "payments.input.timestamp" });
  return value;
}
const unexpired = (lot, now) => lot.expiresAt === null || lot.expiresAt > now;
const available = (lots, now) => lots.reduce((sum, lot) => sum + (unexpired(lot, now) ? lot.remaining : 0), 0);
// Credits a refunded grant took back after they were spent: the balance shows them as negative, and later grants pay
// them off first. While there is a deficit no unexpired credits remain, so every debit is refused.
const deficitOf = (state) => Number(state.deficit || 0);

/** Takes `quantity` from the unexpired lots, soonest expiring first; answers what it could not take. */
function takeFromLots(lots, quantity, now) {
  let remaining = quantity;
  for (const lot of lots.filter((item) => unexpired(item, now)).sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity))) {
    const taken = Math.min(remaining, lot.remaining);
    lot.remaining -= taken;
    remaining -= taken;
    if (!remaining) break;
  }
  return remaining;
}

async function once(tx, key, input, work) {
  const digest = fingerprint(input);
  const previous = await tx.find(key);
  if (previous) {
    if (previous.digest !== digest) fail("payment_reference_conflict", "This business reference was already used with different inputs.", 409, { messageCode: "payments.reference.differentInputs" });
    return { ...previous.result, duplicate: true };
  }
  const result = await work();
  await tx.record(key, { digest, input, result });
  return { ...result, duplicate: false };
}

async function grant(tx, { reference: id, units: quantity, expiresAt }, now) {
  reference(id); units(quantity);
  if (expiresAt !== null) timestamp(expiresAt);
  return once(tx, `grant:${id}`, [quantity, expiresAt], async () => {
    if (!Number.isSafeInteger(available(tx.state.lots, now) + quantity)) fail("payment_balance_limit", "Credit balance exceeds the supported integer range.");
    // An expired lot with units left stays, so revoking its grant later knows how much of it was spent.
    tx.state.lots = tx.state.lots.filter((lot) => unexpired(lot, now) || lot.remaining > 0);
    const paidOff = Math.min(deficitOf(tx.state), quantity);
    tx.state.deficit = deficitOf(tx.state) - paidOff;
    tx.state.lots.push({ id, remaining: quantity - paidOff, expiresAt });
    return { granted: quantity, expiresAt, ...(paidOff ? { paidOff } : {}) };
  });
}

/**
 * Server-side domain API. The application authorizes the billable subject before
 * invoking it; none of these methods is an HTTP endpoint or a browser authority.
 * @param {object} dependencies
 * @param {import("./types.js").PaymentStore} dependencies.store
 * @param {import("./types.js").PaymentConfiguration} dependencies.configuration
 * @param {() => number} [dependencies.clock]
 */
function createPaymentService({ store, configuration, clock = () => Date.now() }) {
  // readable-check: allow method-probe - input validation: the application passes its own payment store
  if (typeof store?.withAccount !== "function" || typeof store?.inspect !== "function") {
    throw new TypeError(
      "createPaymentService requires a payment store: register PaymentStoreFeature from @jskit-ai/payments-core/server/storage " +
      "in your server providers and pass the payments.store it provides."
    );
  }
  if (!configuration?.plans) {
    throw new TypeError("createPaymentService requires validated payment configuration: pass validatePaymentConfiguration(document) from @jskit-ai/payments-core/shared.");
  }
  const plans = structuredClone(configuration.plans);
  const environments = structuredClone(configuration.environments);
  function checkScope(scope) {
    const expected = environments[scope?.environment];
    if (!expected || expected.integrationId !== scope.integrationId || expected.providerAccountId !== scope.providerAccountId) {
      fail("payment_scope_invalid", "The payment scope does not match this environment's merchant configuration.", 403, {
        messageCode: "payments.scope.merchantMismatch"
      });
    }
  }

  async function inspect(scope) {
    checkScope(scope);
    const state = await store.inspect(scope);
    const now = timestamp(clock());
    const subscriptions = Object.values(state.subscriptions);
    const features = [...new Set(subscriptions.filter((subscription) =>
      subscription.status === "active" && subscription.periodEnd > now && plans[subscription.planId])
      .flatMap((subscription) => plans[subscription.planId].features))];
    return { balance: available(state.lots, now) - deficitOf(state), features, subscriptions };
  }

  async function requireFeature(scope, feature) {
    if (!(await inspect(scope)).features.includes(feature)) fail("payment_feature_required", "Your subscription does not include this feature.", 403);
  }

  async function grantCredits(scope, input) {
    checkScope(scope);
    return store.withAccount(scope, (tx) => grant(tx, input, timestamp(clock())));
  }

  async function debitCredits(scope, { reference: id, units: quantity }) {
    checkScope(scope);
    reference(id); units(quantity);
    return store.withAccount(scope, (tx) => once(tx, `debit:${id}`, [quantity], async () => {
      const now = timestamp(clock());
      if (available(tx.state.lots, now) < quantity) fail("payment_insufficient_credits", "Not enough credits for this action.", 409);
      let remaining = quantity;
      const allocations = [];
      const lots = tx.state.lots.filter((lot) => unexpired(lot, now))
        .sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));
      for (const lot of lots) {
        const taken = Math.min(remaining, lot.remaining);
        if (!taken) continue;
        lot.remaining -= taken;
        remaining -= taken;
        allocations.push({ grantId: lot.id, units: taken });
        if (!remaining) break;
      }
      return { debited: quantity, allocations };
    }));
  }

  async function refundDebit(scope, { debitReference }) {
    checkScope(scope);
    reference(debitReference);
    return store.withAccount(scope, (tx) => once(tx, `refund:${debitReference}`, [debitReference], async () => {
      const debit = await tx.find(`debit:${debitReference}`);
      if (!debit) fail("payment_debit_missing", "No debit exists for this reference.", 404);
      const now = timestamp(clock());
      let restored = 0;
      for (const allocation of debit.result.allocations) {
        const lot = tx.state.lots.find((item) => item.id === allocation.grantId);
        if (lot && unexpired(lot, now)) {
          lot.remaining += allocation.units;
          restored += allocation.units;
        }
      }
      return { restored, expired: debit.result.debited - restored };
    }));
  }

  /**
   * Takes a grant back, as a store refund or revocation does: what is left of it is removed, the part already spent
   * comes out of the subject's other credits, and what they cannot cover becomes a deficit, shown as a negative
   * balance and paid off first by later grants. Once per grant.
   * @param {object} scope
   * @param {{ reference: string }} input The grant's own reference.
   */
  async function revokeGrant(scope, { reference: id }) {
    checkScope(scope);
    reference(id);
    return store.withAccount(scope, (tx) => once(tx, `revoke:${id}`, [id], async () => {
      const granted = await tx.find(`grant:${id}`);
      if (!granted) fail("payment_grant_missing", "No grant exists for this reference.", 404, { messageCode: "payments.grant.missing" });
      const now = timestamp(clock());
      const total = granted.result.granted;
      const lot = tx.state.lots.find((item) => item.id === id);
      // A missing lot was fully spent: grant() prunes only expired lots with nothing left.
      const removed = lot ? lot.remaining : 0;
      tx.state.lots = tx.state.lots.filter((item) => item.id !== id);
      // The part that paid off a deficit counts as spent, so the debt it cleared is owed again.
      const uncovered = takeFromLots(tx.state.lots, total - removed, now);
      tx.state.deficit = deficitOf(tx.state) + uncovered;
      return { revoked: total, removed, deficit: uncovered, balance: available(tx.state.lots, now) - deficitOf(tx.state) };
    }));
  }

  /**
   * Sets a store subscription's state from the store's own renewal facts, once per store event: "active" and "grace"
   * (the store's billing retry period) grant the plan's features until `periodEnd`; "expired" and "revoked" grant none.
   * Web and store subscriptions of a subject combine in `inspect`.
   * @param {object} scope
   * @param {{ id: string, planId: string, status: "active" | "grace" | "expired" | "revoked", periodEnd: number, reference: string }} input
   */
  async function applyStoreSubscription(scope, { id, planId, status, periodEnd, reference: eventId }) {
    checkScope(scope);
    reference(id);
    reference(eventId);
    timestamp(periodEnd);
    if (!["active", "grace", "expired", "revoked"].includes(status) || !Object.hasOwn(plans, planId)) {
      fail("payment_provider_result_invalid", "Check the store subscription's plan and state.", 502, { messageCode: "payments.store.subscriptionInvalid" });
    }
    return store.withAccount(scope, (tx) => once(tx, `store-event:${eventId}`, [id, planId, status, periodEnd], async () => {
      const key = `store:${id}`;
      const granting = status === "active" || status === "grace";
      tx.state.subscriptions[key] = { id: key, status: granting ? "active" : "canceled", planId, periodEnd, source: "store", storeStatus: status };
      return { subscriptionId: key, status };
    }));
  }

  // Called only after provider signature/account verification. Resolve customer
  // from a server-created binding; never use a subject ID from webhook metadata.
  // Load fresh provider facts under the account lock, so reordered events cannot
  // overwrite newer state. A failed load rolls back the event receipt and grants.
  async function reconcileEvent(merchantScope, { eventId, customerId, load }) {
    checkScope(merchantScope);
    reference(eventId); reference(customerId);
    // readable-check: allow method-probe - input validation: the caller passes its authenticated provider reconciliation
    if (typeof load !== "function") throw new TypeError("Supply an authenticated provider reconciliation function.");
    const subjectId = await store.resolveCustomer(merchantScope, customerId);
    if (!subjectId) fail("payment_customer_unbound", "Bind this provider customer before processing its events.", 409);
    const scope = { ...merchantScope, subjectId };
    return store.withAccount(scope, (tx) => once(tx, `event:${eventId}`, [customerId], async () => {
      const { subscription, renewal } = await load();
      reference(subscription?.id);
      if (!["active", "trialing", "past_due", "paused", "canceled", "unpaid", "incomplete", "incomplete_expired"].includes(subscription.status) ||
          !Object.hasOwn(plans, subscription.planId)) fail("payment_provider_result_invalid", "Check the provider subscription and logical price binding.", 502, { messageCode: "payments.provider.subscriptionBinding" });
      timestamp(subscription.periodEnd);
      tx.state.subscriptions[subscription.id] = {
        id: subscription.id, status: subscription.status, planId: subscription.planId, periodEnd: subscription.periodEnd
      };
      let creditGrant = null;
      if (renewal) {
        reference(renewal.id);
        timestamp(renewal.periodEnd);
        if (!Object.hasOwn(plans, renewal.planId)) fail("payment_provider_result_invalid", "Check the renewal's logical price binding.", 502, { messageCode: "payments.provider.renewalBinding" });
        const quantity = plans[renewal.planId].renewalCredits;
        // A provider invoice/transaction is the business key, not its delivery ID.
        if (quantity) creditGrant = await grant(tx, { reference: `renewal:${renewal.id}`, units: quantity, expiresAt: renewal.periodEnd }, timestamp(clock()));
      }
      return { subscriptionId: subscription.id, creditGrant };
    }));
  }

  return Object.freeze({
    inspect,
    requireFeature,
    grantCredits,
    debitCredits,
    refundDebit,
    revokeGrant,
    applyStoreSubscription,
    reconcileEvent
  });
}

export { createPaymentService, PaymentError };
