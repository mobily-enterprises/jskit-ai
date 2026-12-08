import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  SERVICE_KEY_PURPOSE,
  USER_KEY_PURPOSE,
  createLocalAuthService,
  createLocalFileBackend,
  createServiceKeyRecord,
  createUserKeyRecord
} from "../src/server/lib/index.js";
import { NO_PASSWORD } from "../src/server/lib/accounts.js";
import { localServiceOptions } from "../test-support/localService.js";
import { sessionCookies } from "../test-support/oauthHarness.js";

// A service key lets another application's server call this app's bearer routes as the users it names, one per call
// (Act-As-User), with exactly that user's rights. A user key is a person's own key, which acts only as that person.
// Every way a call can go wrong is refused in words, and none falls back to the key's own user.

async function startService(t) {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-local-service-keys-"));
  t.after(() => fs.rm(storeDir, { recursive: true, force: true }));
  const backend = createLocalFileBackend({ storeDir });
  const service = createLocalAuthService({ ...localServiceOptions(), backend });
  const account = async (email) => (await service.register({ email, password: "correct horse" })).actor;
  const robot = await account("mercbot@example.com");
  const anna = await account("anna@example.com");
  await backend.withTransaction((tx) => tx.users.create({
    id: "usr_gone", email: "gone@example.com", displayName: "Gone", password: NO_PASSWORD, disabled: true
  }));
  async function issue(userId, options = {}, create = createServiceKeyRecord) {
    const { key, record } = create({ userId, ...options });
    await backend.withTransaction((tx) => tx.sessions.create(record));
    return { key, record };
  }
  const issueUserKey = (userId, options = {}) => issue(userId, options, createUserKeyRecord);
  return { backend, service, robot, anna, issue, issueUserKey };
}

// What a bearer route (credentials: "bearer") hands the auth service: auth-core sets authCredentials.
function call(key, actAs, extra = {}) {
  return {
    authCredentials: "bearer",
    headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(actAs ? { "act-as-user": actAs } : {}) },
    cookies: {},
    ...extra
  };
}

function assertRefused(result, status, code, words) {
  assert.equal(result.authenticated, false);
  assert.equal(result.actor ?? null, null);
  assert.equal(result.refusal?.status, status, JSON.stringify(result.refusal));
  assert.equal(result.refusal.code, code);
  assert.match(result.refusal.message, words);
}

test("a service key acts as the user it names, by id or by email, with that user's identity and the key's name", async (t) => {
  const { service, robot, anna, issue } = await startService(t);
  const { key, record } = await issue(robot.providerUserId);
  assert.equal(record.purpose, SERVICE_KEY_PURPOSE);
  assert.equal(record.userId, robot.providerUserId);
  assert.notEqual(record.tokenHash, key, "the store keeps only the key's hash");
  assert.equal(record.id.length <= 64 && record.tokenHash.length <= 64, true, "it fits a sessions table's 64-character columns");

  const byId = await service.authenticateRequest(call(key, anna.providerUserId));
  assert.equal(byId.authenticated, true);
  assert.equal(byId.credentials, "bearer");
  assert.equal(byId.actor.providerUserId, anna.providerUserId);
  assert.equal(byId.actor.email, "anna@example.com");
  assert.deepEqual(byId.via, { userId: robot.providerUserId, name: robot.displayName, keyId: record.id, kind: "service-key" },
    "the call says which key acted, and that it is a service key");
  assert.equal(byId.session, null, "it writes no cookie");
  assert.equal(byId.secondFactorAt, "", "a route that asks for a second factor refuses it");

  const byEmail = await service.authenticateRequest(call(key, "Anna@Example.com"));
  assert.equal(byEmail.actor.providerUserId, anna.providerUserId);
});

test("a call without a key, with a wrong, revoked or expired key, or with a disabled key user is refused", async (t) => {
  const { backend, service, robot, anna, issue } = await startService(t);
  assertRefused(await service.authenticateRequest(call("", anna.providerUserId)), 401, "auth.serviceKey.required", /service key/u);
  assertRefused(await service.authenticateRequest(call("svk_not-a-key", anna.providerUserId)), 401, "auth.serviceKey.invalid",
    /unknown, revoked or expired/u);
  assertRefused(await service.authenticateRequest({ ...call("", anna.providerUserId), headers: { authorization: "Basic abc", "act-as-user": anna.providerUserId } }),
    401, "auth.serviceKey.invalid", /unknown, revoked or expired/u);

  const revoked = await issue(robot.providerUserId);
  await backend.withTransaction((tx) => tx.sessions.revoke(revoked.record.id));
  assertRefused(await service.authenticateRequest(call(revoked.key, anna.providerUserId)), 401, "auth.serviceKey.invalid", /revoked/u);

  const expired = await issue(robot.providerUserId, { now: Date.now() - 3 * 86_400_000, days: 1 });
  assertRefused(await service.authenticateRequest(call(expired.key, anna.providerUserId)), 401, "auth.serviceKey.invalid", /expired/u);

  const ofGone = await issue("usr_gone");
  assertRefused(await service.authenticateRequest(call(ofGone.key, anna.providerUserId)), 401, "auth.serviceKey.invalid", /disabled/u);
});

test("a person's own sign-in may not act as anyone, on a bearer route or by sending the key as a cookie", async (t) => {
  const { service, robot, anna, issue } = await startService(t);
  const signedIn = (await service.login({ email: "anna@example.com", password: "correct horse" })).session;
  assertRefused(await service.authenticateRequest(call(signedIn.access_token, robot.providerUserId)), 403,
    "auth.serviceKey.notServiceKey", /Only a service key may act as other users/u);
  assertRefused(await service.authenticateRequest(call(signedIn.refresh_token, robot.providerUserId)), 403,
    "auth.serviceKey.notServiceKey", /Only a service key/u);

  const { key } = await issue(robot.providerUserId);
  const asCookie = await service.authenticateRequest({ cookies: sessionCookies({ access_token: "", refresh_token: key }), headers: {} });
  assert.equal(asCookie.authenticated, false, "a service key never signs in a browser");
  const onCookieRoute = await service.authenticateRequest({ cookies: {}, headers: { authorization: `Bearer ${key}`, "act-as-user": anna.providerUserId } });
  assert.equal(onCookieRoute.authenticated, false, "a route that takes cookies ignores the Authorization header");
});

test("a call that names nobody, an unknown user, a disabled user or the key's own user is refused, never run as the key's user", async (t) => {
  const { service, robot, issue } = await startService(t);
  const { key } = await issue(robot.providerUserId);
  assertRefused(await service.authenticateRequest(call(key, "")), 400, "auth.serviceKey.actAsRequired", /Act-As-User/u);
  assertRefused(await service.authenticateRequest(call(key, "  ")), 400, "auth.serviceKey.actAsRequired", /never acts as itself/u);
  assertRefused(await service.authenticateRequest(call(key, "usr_nobody")), 403, "auth.serviceKey.actAsUnknown", /no user "usr_nobody"/u);
  assertRefused(await service.authenticateRequest(call(key, "nobody@example.com")), 403, "auth.serviceKey.actAsUnknown",
    /no user "nobody@example.com"/u);
  assertRefused(await service.authenticateRequest(call(key, "usr_gone")), 403, "auth.serviceKey.actAsInactive", /disabled/u);
  assertRefused(await service.authenticateRequest(call(key, "gone@example.com")), 403, "auth.serviceKey.actAsInactive", /disabled/u);
  assertRefused(await service.authenticateRequest(call(key, robot.providerUserId)), 403, "auth.serviceKey.actAsSelf", /its own service user/u);
});

test("a user key acts as its own user, named or not, and the call says which key acted", async (t) => {
  const { service, anna, issueUserKey } = await startService(t);
  const { key, record } = await issueUserKey(anna.providerUserId);
  assert.equal(record.purpose, USER_KEY_PURPOSE);
  assert.equal(record.userId, anna.providerUserId);
  assert.notEqual(record.tokenHash, key, "the store keeps only the key's hash");

  for (const actAs of ["", anna.providerUserId, "Anna@Example.com"]) {
    const result = await service.authenticateRequest(call(key, actAs));
    assert.equal(result.authenticated, true, `${JSON.stringify(actAs)}: ${JSON.stringify(result.refusal)}`);
    assert.equal(result.credentials, "bearer");
    assert.equal(result.actor.providerUserId, anna.providerUserId);
    assert.deepEqual(result.via, { userId: anna.providerUserId, name: anna.displayName, keyId: record.id, kind: "user-key" },
      "the call says which key acted, and that it is the person's own key");
    assert.equal(result.sessionPurpose, USER_KEY_PURPOSE);
    assert.equal(result.session, null, "it writes no cookie");
    assert.equal(result.secondFactorAt, "", "a route that asks for a second factor refuses it");
  }
});

test("a user key never acts as anyone else, and a service key still never acts as its own user", async (t) => {
  const { service, robot, anna, issue, issueUserKey } = await startService(t);
  const { key } = await issueUserKey(anna.providerUserId);
  for (const actAs of [robot.providerUserId, "mercbot@example.com", "usr_nobody", "nobody@example.com", "usr_gone"]) {
    assertRefused(await service.authenticateRequest(call(key, actAs)), 403, "auth.userKey.actAsOther",
      /A user key acts only as the person who made it/u);
  }
  const serviceKey = await issue(robot.providerUserId);
  assertRefused(await service.authenticateRequest(call(serviceKey.key, robot.providerUserId)), 403, "auth.serviceKey.actAsSelf",
    /its own service user/u);
  assertRefused(await service.authenticateRequest(call(serviceKey.key, "")), 400, "auth.serviceKey.actAsRequired", /Act-As-User/u);
});

test("a revoked or expired user key, or one whose user is disabled, is refused; a password change ends it", async (t) => {
  const { backend, service, anna, issueUserKey } = await startService(t);
  const revoked = await issueUserKey(anna.providerUserId);
  await backend.withTransaction((tx) => tx.sessions.revoke(revoked.record.id));
  assertRefused(await service.authenticateRequest(call(revoked.key)), 401, "auth.serviceKey.invalid", /revoked/u);

  const expired = await issueUserKey(anna.providerUserId, { now: Date.now() - 3 * 86_400_000, days: 1 });
  assertRefused(await service.authenticateRequest(call(expired.key)), 401, "auth.serviceKey.invalid", /expired/u);

  const ofGone = await issueUserKey("usr_gone");
  assertRefused(await service.authenticateRequest(call(ofGone.key)), 401, "auth.serviceKey.invalid", /disabled/u);
  assertRefused(await service.authenticateRequest(call(ofGone.key, "usr_gone")), 401, "auth.serviceKey.invalid", /disabled/u);

  const live = await issueUserKey(anna.providerUserId);
  assert.equal((await service.authenticateRequest(call(live.key))).authenticated, true);
  const signedIn = (await service.login({ email: "anna@example.com", password: "correct horse" })).session;
  await service.changePassword({ cookies: sessionCookies(signedIn), headers: {} },
    { currentPassword: "correct horse", newPassword: "battery staple" });
  assertRefused(await service.authenticateRequest(call(live.key)), 401, "auth.serviceKey.invalid", /revoked/u);
});

test("a user key never signs in a browser, and a route that takes cookies ignores it", async (t) => {
  const { service, anna, issueUserKey } = await startService(t);
  const { key } = await issueUserKey(anna.providerUserId);
  const asCookie = await service.authenticateRequest({ cookies: sessionCookies({ access_token: "", refresh_token: key }), headers: {} });
  assert.equal(asCookie.authenticated, false, "a user key never signs in a browser");
  const onCookieRoute = await service.authenticateRequest({ cookies: {}, headers: { authorization: `Bearer ${key}` } });
  assert.equal(onCookieRoute.authenticated, false, "a route that takes cookies ignores the Authorization header");
});

// A store whose accounts may share an email, as an app whose accounts are its contacts: it answers every match.
function withSharedEmails(backend, accounts) {
  return {
    ...backend,
    withTransaction: (work) => backend.withTransaction((tx) => work({
      ...tx,
      users: {
        ...tx.users,
        async findById(id) {
          return accounts.find((account) => account.id === id) || tx.users.findById(id);
        },
        async findAllByEmail(email) {
          return [...await tx.users.findAllByEmail(email), ...accounts.filter((account) => account.email === email)];
        }
      }
    }))
  };
}

test("an email names a user only when exactly one enabled account has it; two enabled accounts with it name no one", async (t) => {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-local-service-keys-shared-"));
  t.after(() => fs.rm(storeDir, { recursive: true, force: true }));
  const fileBackend = createLocalFileBackend({ storeDir });
  const plain = createLocalAuthService({ ...localServiceOptions(), backend: fileBackend });
  const robot = (await plain.register({ email: "mercbot@example.com", password: "correct horse" })).actor;
  const anna = (await plain.register({ email: "anna@example.com", password: "correct horse" })).actor;
  const contact = (id, email, disabled) => ({ id, email, displayName: id, password: NO_PASSWORD, disabled });
  const backend = withSharedEmails(fileBackend, [
    contact("usr_twin_1", "twin@example.com", false), contact("usr_twin_2", "twin@example.com", false),
    contact("usr_anna_old", "anna@example.com", true),
    contact("usr_gone_1", "gone@example.com", true), contact("usr_gone_2", "gone@example.com", true)
  ]);
  const service = createLocalAuthService({ ...localServiceOptions(), backend });
  const { key, record } = createServiceKeyRecord({ userId: robot.providerUserId });
  await fileBackend.withTransaction((tx) => tx.sessions.create(record));

  assertRefused(await service.authenticateRequest(call(key, "Twin@Example.com")), 403, "auth.serviceKey.actAsAmbiguous",
    /More than one user has the email "Twin@Example.com".*by its id/u);
  const byId = await service.authenticateRequest(call(key, "usr_twin_2"));
  assert.equal(byId.refusal?.code, undefined, "each twin may still be acted as by id");
  const one = await service.authenticateRequest(call(key, "anna@example.com"));
  assert.equal(one.actor.providerUserId, anna.providerUserId, "a disabled account with the same email does not count");
  assertRefused(await service.authenticateRequest(call(key, "gone@example.com")), 403, "auth.serviceKey.actAsInactive", /disabled/u);

  const twinsKey = createUserKeyRecord({ userId: "usr_twin_1" });
  await fileBackend.withTransaction((tx) => tx.sessions.create(twinsKey.record));
  assertRefused(await service.authenticateRequest(call(twinsKey.key, "twin@example.com")), 403, "auth.serviceKey.actAsAmbiguous",
    /names no one/u);
  assert.equal((await service.authenticateRequest(call(twinsKey.key, "usr_twin_1"))).actor?.providerUserId, "usr_twin_1",
    "a user key whose email is shared names its user by id");
  assert.equal((await service.authenticateRequest(call(twinsKey.key))).actor?.providerUserId, "usr_twin_1");

  const before = createLocalAuthService({ ...localServiceOptions(), backend: { ...fileBackend,
    withTransaction: (work) => fileBackend.withTransaction((tx) => work({ ...tx, users: { ...tx.users, findAllByEmail: undefined } })) } });
  await assert.rejects(before.authenticateRequest(call(key, "anna@example.com")), /users\.findAllByEmail\(email\).*add it to the local auth backend/u,
    "a backend without the lookup fails naming its fix");
});

test("the file backend answers every account with an email, and none for an email no one has", async (t) => {
  const { backend, anna } = await startService(t);
  const found = await backend.withTransaction((tx) => tx.users.findAllByEmail("anna@example.com"));
  assert.deepEqual(found.map((user) => user.id), [anna.providerUserId]);
  assert.deepEqual(await backend.withTransaction((tx) => tx.users.findAllByEmail("nobody@example.com")), []);
});

test("a key's lifetime is whole days, at most ten years, and it names its user", () => {
  for (const options of [{ userId: "" }, { userId: "usr_a", days: 0 }, { userId: "usr_a", days: 3651 }, { userId: "usr_a", days: 1.5 }]) {
    assert.throws(() => createServiceKeyRecord(options), /createServiceKeyRecord/u, JSON.stringify(options));
    assert.throws(() => createUserKeyRecord(options), /createUserKeyRecord/u, JSON.stringify(options));
  }
  const userKey = createUserKeyRecord({ userId: "usr_a", now: Date.UTC(2026, 10, 24), days: 30 });
  assert.match(userKey.key, /^usk_[A-Za-z0-9_-]{43}$/u);
  assert.equal(userKey.record.expiresAt, new Date(Date.UTC(2026, 10, 24) + 30 * 86_400_000).toISOString());
  assert.equal(userKey.record.id.length <= 64 && userKey.record.tokenHash.length <= 64, true);
  const now = Date.UTC(2026, 10, 24);
  const { key, record } = createServiceKeyRecord({ userId: "usr_a", now });
  assert.match(key, /^svk_[A-Za-z0-9_-]{43}$/u);
  assert.equal(record.createdAt, new Date(now).toISOString());
  assert.equal(record.expiresAt, new Date(now + 365 * 86_400_000).toISOString(), "a year unless it says");
});
