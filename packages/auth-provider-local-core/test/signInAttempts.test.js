import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createLocalAuthService, createLocalFileBackend } from "../src/server/lib/index.js";
import { resolveLocalAuthConfig } from "../src/server/lib/config.js";
import { localServiceOptions } from "../test-support/localService.js";
import { attemptsRefusedFor, exerciseSignInAttempts } from "../test-support/signInAttemptsScenario.js";

// Each email address's sign-in attempts are limited per window, right passwords included, whether or not it has an
// account. The limit across servers sharing one count is proved in @jskit-ai/auth-provider-local-db-core.

const NOW = Date.parse("2026-12-07T10:00:00.000Z");

async function startService(t, env = {}) {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-attempts-"));
  t.after(() => fs.rm(storeDir, { recursive: true, force: true }));
  return createLocalAuthService({ ...localServiceOptions({ env }), backend: createLocalFileBackend({ storeDir }) });
}

test("with nothing set, an email address gets 10 sign-in attempts in 15 minutes and another address its own", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  await exerciseSignInAttempts(t, [await startService(t)], { limit: 10, windowSeconds: 900 });
});

test("AUTH_LOCAL_SIGN_IN_ATTEMPTS_PER_ACCOUNT and AUTH_LOCAL_SIGN_IN_ATTEMPTS_WINDOW_SECONDS change the limit", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const service = await startService(t, {
    AUTH_LOCAL_SIGN_IN_ATTEMPTS_PER_ACCOUNT: "3",
    AUTH_LOCAL_SIGN_IN_ATTEMPTS_WINDOW_SECONDS: "120"
  });
  await exerciseSignInAttempts(t, [service], { limit: 3, windowSeconds: 120 });
});

test("an address without an account is limited the same, and every spelling of an address counts as one", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const service = await startService(t, { AUTH_LOCAL_SIGN_IN_ATTEMPTS_PER_ACCOUNT: "3" });
  const signIn = (email) => service.login({ email, password: "a guess" });
  for (const email of ["Nobody@Example.com", " nobody@example.com", "NOBODY@EXAMPLE.COM"]) {
    await assert.rejects(signIn(email), { status: 401 });
  }
  await assert.rejects(signIn("nobody@example.com"), attemptsRefusedFor(900));
});

test("sign-in attempt settings are checked at startup", () => {
  const resolve = (env) => resolveLocalAuthConfig({
    appRoot: os.tmpdir(),
    env: { APP_ENV: "test", AUTH_LOCAL_SESSION_SECRET: "test-session-secret", ...env },
    fileBackend: false,
    emailRecovery: false
  });
  assert.deepEqual(resolve({}).signInAttempts, { limit: 10, windowMs: 900_000 });
  assert.deepEqual(resolve({ AUTH_LOCAL_SIGN_IN_ATTEMPTS_PER_ACCOUNT: " ", AUTH_LOCAL_SIGN_IN_ATTEMPTS_WINDOW_SECONDS: "" }).signInAttempts,
    { limit: 10, windowMs: 900_000 }, "blank is unset");
  assert.deepEqual(resolve({ AUTH_LOCAL_SIGN_IN_ATTEMPTS_PER_ACCOUNT: "30", AUTH_LOCAL_SIGN_IN_ATTEMPTS_WINDOW_SECONDS: "3600" }).signInAttempts,
    { limit: 30, windowMs: 3_600_000 });
  assert.throws(() => resolve({ AUTH_LOCAL_SIGN_IN_ATTEMPTS_PER_ACCOUNT: "0" }),
    /AUTH_LOCAL_SIGN_IN_ATTEMPTS_PER_ACCOUNT must be a positive whole number/u);
  assert.throws(() => resolve({ AUTH_LOCAL_SIGN_IN_ATTEMPTS_WINDOW_SECONDS: "15 minutes" }),
    /AUTH_LOCAL_SIGN_IN_ATTEMPTS_WINDOW_SECONDS must be a positive whole number/u);
  assert.throws(() => resolve({ AUTH_LOCAL_SIGN_IN_ATTEMPTS_WINDOW_SECONDS: "86401" }),
    /AUTH_LOCAL_SIGN_IN_ATTEMPTS_WINDOW_SECONDS must be at most 86400/u);
});

test("a local auth service given no rate limits to count sign-in attempts in is refused when it is made", async (t) => {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "jskit-auth-attempts-"));
  t.after(() => fs.rm(storeDir, { recursive: true, force: true }));
  assert.throws(() => createLocalAuthService({ ...localServiceOptions(), backend: createLocalFileBackend({ storeDir }), rateLimits: undefined }), {
    name: "TypeError",
    message: "createLocalAccounts() takes rateLimits, the runtime.http.rate-limits each email address's sign-in attempts count in."
  });
});
