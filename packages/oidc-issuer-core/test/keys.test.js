import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createAccount, createBrowser, redeemCode, registerApp, signInThroughHub, verifyIdToken } from "./support/browser.js";
import { systemClock } from "../src/server/clock.js";
import { createSigningKeyStore } from "../src/server/signingKeys.js";
import { OWNER_EMAIL, createDatabase, silentLogger, startHub } from "./support/hub.js";

const PASSWORD = "correct horse battery staple";
let hub;
let client;
let clock = Date.now();

async function idToken() {
  const { callbackUrl, pkce } = await signInThroughHub(createBrowser(), hub.url, client, { email: OWNER_EMAIL, password: PASSWORD });
  return (await redeemCode(hub.url, client, callbackUrl, pkce)).body.id_token;
}

before(async () => {
  hub = await startHub({ now: () => new Date(clock) });
  client = (await registerApp(hub.url)).body;
  const owner = createBrowser();
  await createAccount(owner, hub.url, { email: OWNER_EMAIL, password: PASSWORD });
  const token = new URL(hub.mailer.lastLink()).searchParams.get("token");
  await owner.api(`${hub.url}/hub/api/email/confirm`, { body: { token } });
  hub.owner = owner;
});

after(async () => {
  await hub?.stop();
});

test("the signing key is created once and stored encrypted", async () => {
  const rows = await hub.knex("oidc_issuer_signing_keys");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, "active");
  assert.ok(!rows[0].private_jwk_encrypted.includes("\"d\""), "the private key is not stored in clear");
});

test("16. an old token verifies while its key is retiring and fails after retirement", async () => {
  const oldToken = await idToken();
  const oldKid = JSON.parse(Buffer.from(oldToken.split(".")[0], "base64url")).kid;

  const rotated = await hub.owner.api(`${hub.url}/hub/api/admin/keys/rotate`, { body: {} });
  assert.equal(rotated.status, 200);
  const { kid: newKid, keys } = await rotated.json();
  assert.notEqual(newKid, oldKid);
  // The admin keys page's summary: both keys were made at the same clock reading here, so it is read by kid.
  const summary = Object.fromEntries(keys.map((key) => [key.kid, [key.state, key.retireAfter === null ? null : new Date(key.retireAfter).getTime()]]));
  assert.deepEqual(summary, { [newKid]: ["active", null], [oldKid]: ["retiring", clock + 2 * 3600 * 1000] }, "the old key retires two hours after the rotation");

  const newToken = await idToken();
  assert.equal(JSON.parse(Buffer.from(newToken.split(".")[0], "base64url")).kid, newKid, "the new key signs");
  await verifyIdToken(hub.url, client, oldToken);

  clock += 2 * 3600 * 1000 + 1000;
  await hub.issuer.maintain();
  const jwks = await (await fetch(`${hub.url}/oidc/jwks`)).json();
  assert.deepEqual(jwks.keys.map((key) => key.kid), [newKid]);
  await assert.rejects(() => verifyIdToken(hub.url, client, oldToken));
  const apps = await (await hub.owner.request(`${hub.url}/hub/api/admin/apps`)).json();
  assert.deepEqual(apps.keys.map((key) => [key.kid, key.state]), [[newKid, "active"]], "a retired key leaves the summary");
});

test("only the owner can rotate the signing key", async () => {
  const someone = createBrowser();
  await createAccount(someone, hub.url, { email: "ada@example.test", password: PASSWORD });
  assert.equal((await someone.api(`${hub.url}/hub/api/admin/keys/rotate`, { body: {} })).status, 403);
});

test("a hub started with a different secret stops with a sentence naming OIDC_HUB_SECRET", async () => {
  const database = await createDatabase();
  try {
    await createSigningKeyStore({ knex: database, secret: "the-first-hub-secret-0123456789abcdef0123", now: systemClock })
      .ensureActiveKey();
    await assert.rejects(
      createSigningKeyStore({ knex: database, secret: "a-different-hub-secret-0123456789abcdef01", now: systemClock }).jwks(),
      (error) => error.name === "HubConfigError" && /OIDC_HUB_SECRET/u.test(error.message)
    );
  } finally {
    await database.destroy();
  }
});

test("a protocol request whose signing-key read fails answers 503 temporarily_unavailable and logs the error", async () => {
  const errors = [];
  const own = await startHub({ logger: { ...silentLogger, error: (fields, message) => errors.push({ fields, message }) } });
  try {
    await own.knex.schema.renameTable("oidc_issuer_signing_keys", "oidc_issuer_signing_keys_away");
    const response = await fetch(`${own.url}/oidc/jwks`);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("content-type"), "application/json");
    assert.deepEqual(await response.json(), { error: "temporarily_unavailable", error_description: "The accounts hub cannot sign right now." });
    assert.deepEqual(errors.map(({ message }) => message), ["The accounts hub could not read its signing keys."]);
    assert.match(errors[0].fields.err.message, /oidc_issuer_signing_keys/u);
    await own.knex.schema.renameTable("oidc_issuer_signing_keys_away", "oidc_issuer_signing_keys");
    assert.equal((await fetch(`${own.url}/oidc/jwks`)).status, 200, "the next request after the keys are readable again signs");
  } finally {
    await own.stop();
  }
});
