import assert from "node:assert/strict";
import os from "node:os";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AuthExtensionsProvider } from "@jskit-ai/auth-core/server/providers/AuthExtensionsProvider";
import { requireTestDatabase } from "@jskit-ai/database-runtime/server/testDatabases";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createCapabilityRuntime, defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { RateLimitsProvider } from "../../../database-runtime/src/server/providers/RateLimitsProvider.js";
import { AuthLocalProvider } from "../../../auth-provider-local-core/src/server/providers/AuthLocalProvider.js";
import { exerciseSignInAttempts } from "../../../auth-provider-local-core/test-support/signInAttemptsScenario.js";
import { AuthLocalDatabaseBackendProvider } from "../../src/server/providers/AuthLocalDatabaseBackendProvider.js";
import { localAuthRuntimeInputs } from "./localAuthRuntime.js";

// Two servers of one application behind a router that sends each request to either, on one database: each starts
// local auth on its database backend and @jskit-ai/database-runtime's shared rate-limit counts, as an installed
// application does, so one email address's sign-in attempts count once across both.

const NOW = Date.parse("2026-12-07T10:00:00.000Z");
const PASSWORD = "correct horse battery staple";
const RATE_LIMIT_MIGRATIONS = fileURLToPath(new URL("../../../database-runtime/migrations", import.meta.url));

/**
 * One server: local auth with its database backend and the shared rate-limit counts, on `knex`, stopped after the test.
 * @param {import("node:test").TestContext} context
 * @param {import("knex").Knex} knex
 * @param {Record<string, string>} env
 */
async function startServer(context, knex, env) {
  const { inputs } = await localAuthRuntimeInputs(knex);
  let authService = null;
  const probe = defineProvider({
    id: "test.auth.sign-in-attempts",
    requires: { service: "auth.service" },
    setup({ service }) {
      authService = service;
      return {};
    }
  });
  const runtime = createCapabilityRuntime({
    inputs: {
      ...inputs,
      "runtime.app-root": os.tmpdir(),
      "runtime.env": Object.freeze({
        APP_ENV: "test",
        APP_PUBLIC_URL: "http://localhost:5173",
        AUTH_LOCAL_SESSION_SECRET: "test-session-secret",
        AUTH_LOCAL_EMAIL_CONFIRMATION: "false",
        ...env
      }),
      "runtime.logger": silentLogger
    },
    providers: [AuthExtensionsProvider, AuthLocalDatabaseBackendProvider, RateLimitsProvider, AuthLocalProvider, probe]
  });
  await runtime.start();
  context.after(() => runtime.shutdown());
  return authService;
}

/**
 * Two servers on the database `open` gives, its rate-limit table migrated as an application's setup migrates it.
 * @param {import("node:test").TestContext} context
 * @param {(context: import("node:test").TestContext, suffix: string) => Promise<{ knex: import("knex").Knex }>} open
 * @param {string} suffix
 * @param {Record<string, string>} [env]
 */
async function startTwoServers(context, open, suffix, env = {}) {
  const { knex } = await open(context, suffix);
  await knex.migrate.latest({ directory: RATE_LIMIT_MIGRATIONS, loadExtensions: [".cjs"] });
  return [await startServer(context, knex, env), await startServer(context, knex, env)];
}

/**
 * The per-account sign-in attempt cases on the database `open` gives.
 * @param {(context: import("node:test").TestContext, suffix: string) => Promise<{ knex: import("knex").Knex }>} open
 * @param {{ database?: boolean, skip?: string | false }} [options] `database` when `open` needs TEST_DB_NAME.
 */
function signInAttemptCases(open, { database = false, skip = false } = {}) {
  const requireDatabase = () => database && requireTestDatabase(process.env);

  test("with nothing set, attempts alternating between two servers share one count: the eleventh is refused on either", { skip }, async (t) => {
    requireDatabase();
    const servers = await startTwoServers(t, open, "da_attempts_default");
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    await exerciseSignInAttempts(t, servers, { limit: 10, windowSeconds: 900 });
  });

  test("AUTH_LOCAL_SIGN_IN_ATTEMPTS_PER_ACCOUNT and its window hold across two servers", { skip }, async (t) => {
    requireDatabase();
    const servers = await startTwoServers(t, open, "da_attempts_setting", {
      AUTH_LOCAL_SIGN_IN_ATTEMPTS_PER_ACCOUNT: "3",
      AUTH_LOCAL_SIGN_IN_ATTEMPTS_WINDOW_SECONDS: "120"
    });
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    await exerciseSignInAttempts(t, servers, { limit: 3, windowSeconds: 120 });
  });

  test("attempts sent to two servers at once all count: exactly the limit signs in", { skip }, async (t) => {
    requireDatabase();
    const [first, second] = await startTwoServers(t, open, "da_attempts_burst", { AUTH_LOCAL_SIGN_IN_ATTEMPTS_PER_ACCOUNT: "4" });
    await first.register({ email: "ada@example.com", password: PASSWORD, displayName: "Ada" });
    const outcomes = await Promise.all(Array.from({ length: 10 }, (_, attempt) =>
      (attempt % 2 ? second : first).login({ email: "ada@example.com", password: PASSWORD }).then(
        () => "signedIn",
        (error) => error.messageCode || error.code
      )));
    assert.equal(outcomes.filter((outcome) => outcome === "signedIn").length, 4, outcomes.join(", "));
    assert.equal(outcomes.filter((outcome) => outcome === "auth.local.login.rateLimited").length, 6, outcomes.join(", "));
  });
}

export { signInAttemptCases };
