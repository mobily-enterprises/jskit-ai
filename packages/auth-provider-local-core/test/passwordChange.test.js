import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createLocalAuthService, createLocalFileBackend } from "../src/server/lib/index.js";
import { localServiceOptions } from "../test-support/localService.js";
import { sessionCookies } from "../test-support/oauthHarness.js";

const EMAIL = "ada@example.com";
const PASSWORD = "correct horse";

async function startService(t) {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-local-password-change-"));
  t.after(() => fs.rm(storeDir, { recursive: true, force: true }));
  const service = createLocalAuthService({ ...localServiceOptions(), backend: createLocalFileBackend({ storeDir }) });
  await service.register({ email: EMAIL, password: PASSWORD });
  return service;
}

async function signIn(service, password = PASSWORD) {
  return sessionCookies((await service.login({ email: EMAIL, password })).session);
}

async function signedIn(service, cookies) {
  return (await service.authenticateRequest({ cookies })).authenticated;
}

test("changing the password signs out the person's other sessions and keeps the one that changed it", async (t) => {
  const service = await startService(t);
  const laptop = await signIn(service);
  const phone = await signIn(service);

  const answer = await service.changePassword({ cookies: phone }, { currentPassword: PASSWORD, newPassword: "a new password" });

  assert.equal(answer.ok, true);
  assert.equal(answer.otherSessionsSignedOut, true, "the change says so, for the screen to tell the person");
  assert.equal(await signedIn(service, laptop), false, "the other session is signed out");
  // The account has a password, so changing it asks for the current one, as the status says.
  const password = (await service.getSecurityStatus({ cookies: phone })).authMethods.find(({ id }) => id === "password");
  assert.equal(password.requiresCurrentPassword, true);
  assert.equal(await signedIn(service, phone), true, "the session that changed the password stays signed in");
  await assert.rejects(signIn(service), /Invalid email or password/u);
  assert.equal(await signedIn(service, await signIn(service, "a new password")), true);
});

test("a wrong current password changes nothing and signs out nothing", async (t) => {
  const service = await startService(t);
  const laptop = await signIn(service);
  const phone = await signIn(service);

  await assert.rejects(
    service.changePassword({ cookies: phone }, { currentPassword: "not my password", newPassword: "a new password" }),
    (error) => error.code === "auth.local.password.currentInvalid" && error.status === 401
  );

  assert.equal(await signedIn(service, laptop), true);
  assert.equal(await signedIn(service, phone), true);
  assert.equal(await signedIn(service, await signIn(service)), true, "the old password still signs in");
  await assert.rejects(signIn(service, "a new password"), /Invalid email or password/u);
});

test("the file backend keeps a custom strategy's password record of any shape, a string with colons included", async (t) => {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-local-password-record-"));
  t.after(() => fs.rm(storeDir, { recursive: true, force: true }));
  // A PHC-style string, as bcrypt or argon2 libraries answer, with the separator the file uses.
  const passwordStrategy = {
    hashPassword: async (password) => `$custom$v=1:${Buffer.from(password).toString("hex")}`,
    verifyPassword: async (password, record) => record === `$custom$v=1:${Buffer.from(password).toString("hex")}`
  };
  const options = (env) => ({
    ...localServiceOptions({ env }),
    passwordStrategy,
    backend: createLocalFileBackend({ storeDir })
  });

  const direct = createLocalAuthService(options());
  await direct.register({ email: EMAIL, password: PASSWORD });
  assert.equal((await direct.login({ email: EMAIL, password: PASSWORD })).actor.email, EMAIL);
  const cookies = await signIn(direct);
  await direct.changePassword({ cookies }, { currentPassword: PASSWORD, newPassword: "a new password" });
  assert.equal((await direct.login({ email: EMAIL, password: "a new password" })).actor.email, EMAIL);

  // A registration waiting for its email keeps the record too, until its link creates the account.
  const confirming = createLocalAuthService(options({ AUTH_LOCAL_EMAIL_CONFIRMATION: "" }));
  const waiting = await confirming.register({ email: "grace@example.com", password: PASSWORD });
  const token = new URL(waiting.confirmationUrl).searchParams.get("confirmation_token");
  await confirming.confirmRegistration({ token, password: PASSWORD });
  assert.equal((await confirming.login({ email: "grace@example.com", password: PASSWORD })).actor.email, "grace@example.com");
});

test("a strategy that only verifies signs in a record it stored its own way, and hashes new passwords with scrypt", async (t) => {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-local-password-verify-only-"));
  t.after(() => fs.rm(storeDir, { recursive: true, force: true }));
  const backend = createLocalFileBackend({ storeDir });
  // An account brought over from another system, its password record in that system's format.
  await backend.withTransaction((tx) => tx.users.create({
    id: "usr_existing", email: "existing@example.com", displayName: "Existing User", password: "custom:existing@example.com:stored-password"
  }));
  const service = createLocalAuthService({
    ...localServiceOptions(),
    backend,
    passwordStrategy: { verifyPassword: async (password, record) => record === `custom:existing@example.com:${password}` }
  });

  assert.equal((await service.login({ email: "existing@example.com", password: "stored-password" })).actor.providerUserId, "usr_existing");
  await assert.rejects(service.login({ email: "existing@example.com", password: "another password" }), /Invalid email or password/u);

  await service.register({ email: "new@example.com", password: "new-password", displayName: "New User" });
  const stored = await backend.withTransaction((tx) => tx.users.findByEmail("new@example.com"));
  assert.equal(stored.password.algorithm, "scrypt");
});
