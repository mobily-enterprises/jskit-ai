import assert from "node:assert/strict";
import test from "node:test";
import { createLocalAuthService, hashPassword } from "@jskit-ai/auth-provider-local-core/server/lib/index";
import { localServiceOptions } from "../../auth-provider-local-core/test-support/localService.js";
import { sessionCookies } from "../../auth-provider-local-core/test-support/passSignInScenario.js";
import { openSqliteLocalAuth } from "./support/localAuthRuntime.js";

// Each write that ends a login (a session revoked, the account disabled or deleted) is announced on the runtime events
// as auth.logins-ended, once it is in the database: realtime then ends its sockets on every server at once.

const ended = (...userIds) => ({ type: "auth.logins-ended", authIdentityIds: userIds.map((userId) => `local:${userId}`) });

// The announcement follows its commit, after the caller's await has returned.
const settled = () => new Promise((resolve) => setImmediate(resolve));

async function announcing(t) {
  const published = [];
  const events = { async publish(event) { published.push(event); } };
  const records = await openSqliteLocalAuth(t, { events });
  for (const id of ["usr_ada", "usr_bea"]) {
    await records.accounts.create({ id, email: `${id}@example.com`, displayName: id, password: await hashPassword(`${id} password value`) });
  }
  const session = (id, userId) => records.sessions.create({
    id, userId, tokenHash: `hash-${id}`, purpose: "normal", expiresAt: "2099-01-01T00:00:00.000Z"
  });
  return { ...records, published, session };
}

test("an account closed in the caller's transaction is announced once, after it commits", async (t) => {
  const { accounts, sessions, inCallerTransaction, published, session } = await announcing(t);
  await session("ses_ada", "usr_ada");

  await inCallerTransaction(async (options) => {
    await accounts.disable("usr_ada", { message: "Closed." }, options);
    await sessions.revokeForUser("usr_ada", options);
    await settled();
    assert.deepEqual(published, [], "nothing is announced before the commit, while the rows still sign Ada in");
  });
  await settled();
  assert.deepEqual(published, [ended("usr_ada")], "the disable and the revoke, one announcement after the commit");
});

test("a revoke, a disable or a delete on its own is announced at once; one that ends nothing is not", async (t) => {
  const { accounts, sessions, published, session } = await announcing(t);
  await session("ses_one", "usr_ada");
  await session("ses_two", "usr_ada");

  await sessions.revoke("ses_one");
  await settled();
  assert.deepEqual(published, [ended("usr_ada")]);

  published.length = 0;
  await sessions.revoke("ses_one");
  await sessions.revoke("ses_missing");
  await sessions.revokeForUser("usr_bea");
  await accounts.disable("usr_missing");
  await settled();
  assert.deepEqual(published, [], "a session already revoked, a missing one and a user without sessions end nothing");

  await sessions.revokeForUser("usr_ada");
  await accounts.disable("usr_bea");
  await settled();
  assert.deepEqual(published, [ended("usr_ada"), ended("usr_bea")]);
});

test("local auth's sign-out, sign-out elsewhere and account deletion announce the account's ended logins", async (t) => {
  const { backend, published } = await announcing(t);
  const service = createLocalAuthService({ ...localServiceOptions(), backend });
  const signIn = async () => ({ cookies: sessionCookies((await service.login({ email: "usr_ada@example.com", password: "usr_ada password value" })).session) });
  const [phone, laptop, tablet] = [await signIn(), await signIn(), await signIn()];
  await settled();
  assert.deepEqual(published, [], "signing in ends no login");

  await service.logout(tablet);
  await settled();
  assert.deepEqual(published, [ended("usr_ada")], "signing out");

  published.length = 0;
  await service.signOutOtherSessions(phone);
  await settled();
  assert.deepEqual(published, [ended("usr_ada")], "signing out everywhere else");
  assert.equal((await service.authenticateRequest(laptop)).authenticated, false);

  published.length = 0;
  await service.deleteAccount(phone, { password: "usr_ada password value" });
  await settled();
  assert.deepEqual(published, [ended("usr_ada")], "deleting the account");
});
