import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createLocalAuthService, createLocalFileBackend } from "../src/server/lib/index.js";
import { localServiceOptions } from "../test-support/localService.js";

const PASSWORD = "correct horse battery staple";

/** A service whose password reset links come back in the answer (development's "dev-response"), with one account. */
async function startService(t) {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-reset-link-"));
  t.after(() => fs.rm(storeDir, { recursive: true, force: true }));
  const service = createLocalAuthService({ ...localServiceOptions(), backend: createLocalFileBackend({ storeDir }) });
  await service.register({ email: "ada@example.com", password: PASSWORD });
  return service;
}

async function resetToken(service) {
  const { recoveryUrl } = await service.requestPasswordReset({ email: "ada@example.com" });
  return new URL(recoveryUrl).searchParams.get("token");
}

test("a password reset link works once, and not after an hour", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T10:00:00.000Z") });
  const service = await startService(t);
  const invalid = /Recovery token is invalid or expired/u;

  const token = await resetToken(service);
  assert.equal((await service.completePasswordRecovery({ code: token, type: "recovery" })).actor.email, "ada@example.com");
  await assert.rejects(() => service.completePasswordRecovery({ code: token, type: "recovery" }), invalid);

  const late = await resetToken(service);
  t.mock.timers.tick(60 * 60 * 1000 + 1000);
  await assert.rejects(() => service.completePasswordRecovery({ code: late, type: "recovery" }), invalid);
});
