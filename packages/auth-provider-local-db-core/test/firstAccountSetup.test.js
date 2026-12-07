import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createFirstAccountSetup, createLocalAuthService } from "../../auth-provider-local-core/src/server/lib/index.js";
import { localServiceOptions } from "../../auth-provider-local-core/test-support/localService.js";
import { openSqliteLocalAuth, startLocalAuthRecords } from "./support/localAuthRuntime.js";

test("a production server whose database has no account asks its first registration for the setup code (database backend)", async (t) => {
  const { backend } = await openSqliteLocalAuth(t);
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-db-setup-"));
  t.after(() => fs.rm(storeDir, { recursive: true, force: true }));
  const options = localServiceOptions({
    env: { APP_ENV: "production", NODE_ENV: "production", AUTH_LOCAL_STORE_DIR: storeDir, AUTH_LOCAL_RECOVERY_DEV_OUTPUT: "" }
  });
  const codes = [];
  const logger = { info() {}, warn: (fields) => codes.push(fields.firstAccountSetupCode), error() {}, debug() {} };

  const start = async () => {
    const firstAccountSetup = createFirstAccountSetup({ backend, config: options.config, logger });
    await firstAccountSetup.start();
    return createLocalAuthService({ ...options, backend, logger, firstAccountSetup });
  };
  const service = await start();
  assert.equal(codes.length, 1);
  assert.equal(service.getCapabilities().features.firstAccountSetupCode, true);
  await assert.rejects(service.register({ email: "owner@example.com", password: "correct horse battery staple" }), {
    code: "auth.local.setup.codeRequired"
  });
  await service.register({ email: "owner@example.com", password: "correct horse battery staple", setupCode: codes[0] });
  assert.equal(service.getCapabilities().features.firstAccountSetupCode, false);

  // Restarted with an account in the database, it makes no code.
  const restarted = await start();
  assert.equal(codes.length, 1);
  assert.equal(restarted.getCapabilities().features.firstAccountSetupCode, false);
});

const PASSWORD = "correct horse battery staple";

/**
 * Two production servers on one database, each with its own backend and started as its provider starts it, behind
 * a router that sends each request to either: what each logged and its service.
 * @param {import("node:test").TestContext} t
 * @param {Record<string, string>} [env]
 */
async function startTwoServers(t, env = {}) {
  const { knex, backend } = await openSqliteLocalAuth(t);
  const { backend: otherBackend } = await startLocalAuthRecords(knex);
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-db-setup-"));
  t.after(() => fs.rm(storeDir, { recursive: true, force: true }));
  const options = localServiceOptions({
    env: { APP_ENV: "production", NODE_ENV: "production", AUTH_LOCAL_STORE_DIR: storeDir, AUTH_LOCAL_RECOVERY_DEV_OUTPUT: "", ...env }
  });
  const start = async (serverBackend) => {
    const codes = [];
    const logger = { info() {}, warn: (fields) => codes.push(fields.firstAccountSetupCode), error() {}, debug() {} };
    const firstAccountSetup = createFirstAccountSetup({ backend: serverBackend, config: options.config, logger });
    await firstAccountSetup.start();
    return { codes, service: createLocalAuthService({ ...options, backend: serverBackend, logger, firstAccountSetup }) };
  };
  return [await start(backend), await start(otherBackend)];
}

// What `read` answers once the server has caught up with the database, waiting a turn of the event loop at a time.
async function settled(read, expected) {
  for (let turn = 0; turn < 200 && read() !== expected; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  return read();
}

test("the setup code one server logs admits the first account through another server on the same database", async (t) => {
  const [first, second] = await startTwoServers(t);
  assert.equal(first.codes.length, 1);
  assert.deepEqual(second.codes, first.codes);
  const owner = await second.service.register({ email: "owner@example.com", password: PASSWORD, setupCode: first.codes[0] });
  assert.ok(owner.session.access_token);
});

test("once one server creates the first account, another server on the same database stops offering first-account sign-up", async (t) => {
  const [first, second] = await startTwoServers(t, { AUTH_LOCAL_SELF_REGISTRATION: "false" });
  const features = (server) => server.service.getCapabilities().features;
  assert.equal(features(second).firstAccountSetupCode, true);
  assert.equal(features(second).password.selfRegister, true);

  await first.service.register({ email: "owner@example.com", password: PASSWORD, setupCode: first.codes[0] });

  // The second server has handled no registration, and still answers from the database.
  assert.equal(await settled(() => features(second).firstAccountSetupCode, false), false);
  assert.equal(features(second).password.selfRegister, false);
});
