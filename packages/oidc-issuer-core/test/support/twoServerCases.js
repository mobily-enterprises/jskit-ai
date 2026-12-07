import assert from "node:assert/strict";
import { test } from "node:test";
import { createRemoteJWKSet, decodeProtectedHeader, jwtVerify } from "jose";
import { errors } from "oidc-provider";
import { createKnexAdapterClass } from "../../src/server/adapter.js";
import { createRateLimiter } from "../../src/server/rateLimits.js";
import { createSigningKeyStore } from "../../src/server/signingKeys.js";
import { createBrowser, createConfirmedAccount, redeemCode, registerApp, signInThroughHub } from "./browser.js";
import { OWNER_EMAIL, migrateHub, startHub } from "./hub.js";

// Two accounts hub servers on one database, as an application runs several copies behind a load balancer with no
// sticky routing: what one server writes, a request the other answers must find.

const PASSWORD = "correct horse battery staple";
const SECRET = "a-test-hub-secret-that-is-long-enough-0123456789";
const now = () => new Date();

/**
 * @param {(context: import("node:test").TestContext) => Promise<import("knex").Knex>} openDatabase The test's own
 *   database, closed after it.
 * @param {{ skip?: string | false }} [options]
 */
function twoServerCases(openDatabase, { skip = false } = {}) {
  async function migratedDatabase(context) {
    const knex = await openDatabase(context);
    await migrateHub(knex);
    return knex;
  }

  /** Hub A and hub B on one database, serving one issuer address (A's). */
  async function twoHubs(context) {
    const knex = await migratedDatabase(context);
    const first = await startHub({ knex });
    context.after(() => first.stop({ keepDatabase: true }));
    const second = await startHub({ knex, env: { APP_PUBLIC_URL: first.url } });
    context.after(() => second.stop({ keepDatabase: true }));
    return { knex, first, second };
  }

  async function signedInCallback(hub) {
    const client = (await registerApp(hub.url)).body;
    await createConfirmedAccount(hub, { email: OWNER_EMAIL, password: PASSWORD });
    const { callbackUrl, pkce } = await signInThroughHub(createBrowser(), hub.url, client, { email: OWNER_EMAIL, password: PASSWORD });
    assert.ok(callbackUrl, "the sign-in reached the app's callback");
    return { client, callbackUrl, pkce };
  }

  test("an authorization code redeemed on two servers at once gives tokens once", { skip }, async (t) => {
    const { first, second } = await twoHubs(t);
    const { client, callbackUrl, pkce } = await signedInCallback(first);

    const answers = await Promise.all([first, second].map((hub) => redeemCode(hub.url, client, callbackUrl, pkce)));
    const statuses = answers.map(({ response }) => response.status).sort();
    assert.deepEqual(statuses, [200, 400], JSON.stringify(answers.map(({ body }) => body)));
    assert.equal(answers.find(({ response }) => response.status === 400).body.error, "invalid_grant");
  });

  test("a code both servers found unconsumed is consumed by one of them only", { skip }, async (t) => {
    const knex = await migratedDatabase(t);
    const [onFirst, onSecond] = [createKnexAdapterClass({ knex, now }), createKnexAdapterClass({ knex, now })]
      .map((Adapter) => new Adapter("AuthorizationCode"));
    await onFirst.upsert("code-1", { jti: "code-1", grantId: "grant-1", clientId: "app_1" }, 60);
    await onFirst.upsert("code-2", { jti: "code-2", grantId: "grant-1", clientId: "app_1" }, 60);

    assert.equal((await onFirst.find("code-1")).consumed, undefined);
    assert.equal((await onSecond.find("code-1")).consumed, undefined);
    const outcomes = await Promise.allSettled([onFirst.consume("code-1"), onSecond.consume("code-1")]);

    assert.deepEqual(outcomes.map(({ status }) => status).sort(), ["fulfilled", "rejected"]);
    const refused = outcomes.find(({ status }) => status === "rejected").reason;
    assert.ok(refused instanceof errors.InvalidGrant, String(refused));
    assert.equal(refused.error, "invalid_grant");
    assert.equal(await onFirst.find("code-2"), undefined, "a code redeemed twice revokes its grant, as a later replay does");
  });

  test("an ID token signed with a key rotated on one server verifies against the other server's JWKS", { skip }, async (t) => {
    const { first, second } = await twoHubs(t);
    const { client, callbackUrl, pkce } = await signedInCallback(first);
    // B has answered with the key set it started with.
    assert.equal((await redeemCode(second.url, client, callbackUrl, pkce)).response.status, 200);

    const newKid = await first.issuer.rotateSigningKey();
    const signIn = await signInThroughHub(createBrowser(), first.url, client, { email: OWNER_EMAIL, password: PASSWORD });
    const idToken = (await redeemCode(first.url, client, signIn.callbackUrl, signIn.pkce)).body.id_token;
    assert.equal(decodeProtectedHeader(idToken).kid, newKid, "the new key signs on the server that rotated it");

    const secondJwks = await (await fetch(`${second.url}/oidc/jwks`)).json();
    assert.ok(secondJwks.keys.some((key) => key.kid === newKid), "the other server publishes the new key at once");
    await jwtVerify(idToken, createRemoteJWKSet(new URL(`${second.url}/oidc/jwks`)), { issuer: first.url, audience: client.client_id });
  });

  test("two servers starting on an empty key table make one active key", { skip }, async (t) => {
    const knex = await migratedDatabase(t);
    const stores = [1, 2, 3].map(() => createSigningKeyStore({ knex, secret: SECRET, now }));
    await Promise.all(stores.map((store) => store.ensureActiveKey()));
    const rows = await knex("oidc_issuer_signing_keys").select("kid", "state");
    assert.equal(rows.length, 1, JSON.stringify(rows));
    assert.equal(rows[0].state, "active");
    const kids = await Promise.all(stores.map(async (store) => (await store.jwks()).keys.map((key) => key.kid)));
    assert.deepEqual(kids, [[rows[0].kid], [rows[0].kid], [rows[0].kid]]);
  });

  test("two servers rotating at once leave one active key", { skip }, async (t) => {
    const knex = await migratedDatabase(t);
    const stores = [1, 2].map(() => createSigningKeyStore({ knex, secret: SECRET, now }));
    await stores[0].ensureActiveKey();
    await Promise.all(stores.map((store) => store.rotate()));
    const active = await knex("oidc_issuer_signing_keys").where({ state: "active" });
    assert.equal(active.length, 1);
    assert.equal((await stores[1].jwks()).keys[0].kid, active[0].kid, "the active key signs");
  });

  test("the first hits on a new rate-limit bucket from two servers at once both count", { skip }, async (t) => {
    const knex = await migratedDatabase(t);
    const limiters = Array.from({ length: 8 }, () => createRateLimiter({ knex, now }));
    const allowed = await Promise.all(limiters.map((limiter) => limiter.signIn("203.0.113.7")));
    assert.deepEqual(allowed, Array(8).fill(true));
    const row = await knex("oidc_issuer_rate_limits").where({ bucket: "sign-in:203.0.113.7" }).first();
    assert.equal(Number(row.hits), 8);
  });
}

export { twoServerCases };
