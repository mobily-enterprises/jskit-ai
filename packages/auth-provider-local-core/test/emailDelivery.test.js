import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { normalizeAuthCapabilities } from "@jskit-ai/auth-core/shared/authCapabilities";
import { createLocalAuthService, createLocalFileBackend } from "../src/server/lib/index.js";
import { localServiceOptions } from "../test-support/localService.js";

// A staging or production server's settings, with an installed recovery sender: no development output.
const SERVER = Object.freeze({ NODE_ENV: "production", AUTH_LOCAL_RECOVERY_DEV_OUTPUT: "" });

/** The emailDelivery capability local auth reports for the environment given. */
async function emailDeliveryOf(t, env) {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-email-delivery-"));
  t.after(() => fs.rm(storeDir, { recursive: true, force: true }));
  const options = localServiceOptions({ env, emailRecovery: true });
  const service = createLocalAuthService({ ...options, backend: createLocalFileBackend({ storeDir }) });
  return service.getCapabilities().features.emailDelivery;
}

test("local auth's capabilities say how its emails reach people, as APP_ENV sends them", async (t) => {
  assert.equal(await emailDeliveryOf(t, { APP_ENV: "production", ...SERVER }), "email");
  assert.equal(await emailDeliveryOf(t, { APP_ENV: "staging", ...SERVER, STAGING_REACHES_REAL_PEOPLE: "true" }), "email");
  assert.equal(await emailDeliveryOf(t, { APP_ENV: "staging", ...SERVER, STAGING_EMAIL_TO: "qa@example.com" }), "staging-redirect");
  // Staging without STAGING_EMAIL_TO, development and test only write each email to the log.
  assert.equal(await emailDeliveryOf(t, { APP_ENV: "staging", ...SERVER }), "log");
  assert.equal(await emailDeliveryOf(t, { APP_ENV: "development" }), "log");
  assert.equal(await emailDeliveryOf(t, { APP_ENV: "test" }), "log");
});

test("the capability normalizer keeps emailDelivery's known values, and a provider that says nothing known sends real email", () => {
  const delivery = (emailDelivery) => normalizeAuthCapabilities({ features: { emailDelivery } }).features.emailDelivery;
  assert.deepEqual(["email", "staging-redirect", "log"].map(delivery), ["email", "staging-redirect", "log"]);
  assert.equal(delivery(undefined), "email");
  assert.equal(delivery("pigeon"), "email");
});
