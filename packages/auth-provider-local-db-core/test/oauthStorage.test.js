import assert from "node:assert/strict";
import test from "node:test";
import { noAppProfiles } from "@jskit-ai/auth-core/server/noAppProfiles";
import { expectFlatQueries } from "@jskit-ai/resource-runtime/test";
import { LOCAL_AUTH_DB_TABLES } from "../src/server/lib/index.js";
import {
  ATTEMPT_COOKIE,
  approveAtProvider,
  createService,
  oidcProviderEntry,
  sessionCookies,
  startOidcProvider
} from "../../auth-provider-local-core/test-support/oauthHarness.js";
import { openSqliteLocalAuth } from "./support/localAuthRuntime.js";
import { sha256Base64url } from "../../auth-provider-local-core/src/server/lib/tokens.js";

test("provider sign-in and linking store identities and single-use attempts in the database", async (t) => {
  const issuer = await startOidcProvider();
  t.after(() => issuer.close());
  const { knex, backend } = await openSqliteLocalAuth(t);
  const service = createService({ backend, oauthProviders: [oidcProviderEntry(issuer)], profileProjector: noAppProfiles });

  const { input, request } = await approveAtProvider(service, { invitationToken: "inv-1", setupCode: "abcde-fghjk" });
  assert.equal((await knex(LOCAL_AUTH_DB_TABLES.oauthAttempts).count({ count: "*" }))[0].count, 1);
  const stored = await knex(LOCAL_AUTH_DB_TABLES.oauthAttempts).first("invitation_token", "setup_code_hash");
  assert.equal(stored.invitation_token, "inv-1", "the attempt keeps the invitation its sign-in started from");
  assert.equal(stored.setup_code_hash, sha256Base64url("ABCDEFGHJK"), "and the hash of the setup code it started with, never the code");
  const result = await service.oauthComplete(input, request);
  assert.equal((await knex(LOCAL_AUTH_DB_TABLES.oauthAttempts).count({ count: "*" }))[0].count, 0);
  await assert.rejects(service.oauthComplete(input, request), { code: "auth.local.oauth.expired" });

  const user = await knex(LOCAL_AUTH_DB_TABLES.users).where({ email: issuer.account.email }).first();
  assert.equal(user.password_hash, "", "a provider-created account has no password");
  assert.deepEqual(
    await knex(LOCAL_AUTH_DB_TABLES.identities).select("user_id", "provider", "provider_subject", "email"),
    [{ user_id: user.id, provider: "google", provider_subject: issuer.account.sub, email: issuer.account.email }]
  );

  const status = await service.getSecurityStatus({ cookies: sessionCookies(result.session) });
  assert.deepEqual(status.authMethods.map(({ id, enabled }) => [id, enabled]), [["password", false], ["oauth:google", true]]);
  await assert.rejects(service.unlinkProvider({ cookies: sessionCookies(result.session) }, { provider: "google" }), {
    code: "auth.local.oauth.lastMethod"
  });

  // Deleting the user removes its identities with it.
  await knex(LOCAL_AUTH_DB_TABLES.users).where({ id: user.id }).delete();
  assert.equal((await knex(LOCAL_AUTH_DB_TABLES.identities).count({ count: "*" }))[0].count, 0);
});

test("deleting an account sends as many statements with 2 linked identities as with 200", async (t) => {
  const { knex, backend } = await openSqliteLocalAuth(t);
  const password = { algorithm: "", version: "", salt: "", hash: "" };
  let accounts = 0;
  await expectFlatQueries({
    sizes: [2, 200],
    environment: { TEST_DB_NAME: "account_deletion" },
    knex,
    async seed(size) {
      accounts += 1;
      const id = `usr_${accounts}`;
      await backend.withTransaction((tx) => tx.users.create({ id, email: `${id}@example.test`, displayName: id, password }));
      await knex(LOCAL_AUTH_DB_TABLES.identities).insert(Array.from({ length: size }, (_, index) => ({
        user_id: id, provider: `provider-${index}`, provider_subject: `${id}-${index}`, email: `${id}@example.test`, created_at: new Date()
      })));
      return id;
    },
    run: (id) => backend.withTransaction((tx) => tx.users.delete(id))
  });
  assert.equal((await knex(LOCAL_AUTH_DB_TABLES.identities).count({ count: "*" }))[0].count, 0);
  assert.equal((await knex(LOCAL_AUTH_DB_TABLES.users).count({ count: "*" }))[0].count, 0);
});

test("concurrent callbacks with one attempt complete at most once", async (t) => {
  const { backend } = await openSqliteLocalAuth(t);
  const attempt = {
    browserKeyHash: "browser-key-hash",
    provider: "google",
    intent: "login",
    userId: "",
    state: "state",
    nonce: "nonce",
    codeVerifier: "verifier",
    returnTo: "/",
    expiresAt: new Date(Date.now() + 60_000).toISOString()
  };
  await backend.withTransaction((tx) => tx.oauthAttempts.create(attempt));
  const taken = await Promise.all([1, 2, 3].map(() => backend.withTransaction((tx) => tx.oauthAttempts.take(attempt.browserKeyHash))));
  assert.equal(taken.filter(Boolean).length, 1);
  assert.equal(taken.find(Boolean).state, "state");
  assert.equal(taken.find(Boolean).userId, "");

  await backend.withTransaction(async (tx) => {
    await tx.oauthAttempts.create({ ...attempt, browserKeyHash: "old", expiresAt: new Date(Date.now() - 1000).toISOString() });
    await tx.oauthAttempts.create({ ...attempt, browserKeyHash: "fresh" });
    assert.equal(await tx.oauthAttempts.deleteExpired(new Date().toISOString()), 1);
    assert.equal(await tx.oauthAttempts.take("old"), null);
  });
});

test("an attempt cookie from another browser finds nothing", async (t) => {
  const issuer = await startOidcProvider();
  t.after(() => issuer.close());
  const { backend } = await openSqliteLocalAuth(t);
  const service = createService({ backend, oauthProviders: [oidcProviderEntry(issuer)], profileProjector: noAppProfiles });
  const { input } = await approveAtProvider(service);
  await assert.rejects(service.oauthComplete(input, { cookies: { [ATTEMPT_COOKIE]: "forged-browser-key" } }), {
    code: "auth.local.oauth.expired"
  });
});
