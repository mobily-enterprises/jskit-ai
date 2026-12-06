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
