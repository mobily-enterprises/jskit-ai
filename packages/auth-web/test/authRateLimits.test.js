import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { ActionProvider } from "@jskit-ai/kernel/server/actions";
import { HttpProvider } from "@jskit-ai/kernel/server/http";
import { AppError, EventProvider } from "@jskit-ai/kernel/server/runtime";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createCapabilityRuntime } from "@jskit-ai/kernel/shared/capabilities";
import { AuthFeature } from "@jskit-ai/auth-core/server/providers/AuthFeature";
import { AuthWebFeature } from "../src/server/AuthWebFeature.js";
import { DEFAULT_AUTH_RATE_LIMITS, resolveAuthRateLimits } from "../src/server/authRateLimits.js";

/** An auth service whose every sign-in is a wrong password. */
function createRefusingAuthService() {
  return {
    async login() {
      throw new AppError(401, "Invalid email or password.", { code: "auth.login.invalidCredentials" });
    },
    async authenticateRequest() {
      return { authenticated: false };
    },
    // Answers every password reset the same, as a provider must whether or not the address has an account (local
    // auth's own test of that: auth-provider-local-core/test/accountEnumeration.test.js).
    async requestPasswordReset() {
      return { ok: true, message: "If an account exists for that email, password reset instructions have been sent." };
    },
    getCapabilities() {
      return { provider: { id: "local", label: "Local" }, features: { passwordRecovery: { request: true, complete: true, delivery: "email" } } };
    },
    async refreshAppSession() {
      throw new AppError(401, "Sign in again.", { code: "auth.session.required" });
    },
    async revokeAppSession() {
      return { ok: true };
    },
    // Answers every handle and link as expired, as local auth does for one that is not the caller's.
    async getRegistrationStatus() {
      return { ok: true, status: "expired" };
    },
    async inspectRegistrationConfirmation() {
      return { ok: true, status: "expired" };
    },
    // Answers every resend as sent, as local auth does whether or not the address waits for one.
    async resendRegisterConfirmation() {
      return { ok: true };
    },
    writeSessionCookies() {},
    clearSessionCookies() {}
  };
}

async function startAuthWeb(t, config = {}) {
  const app = Fastify();
  const runtime = createCapabilityRuntime({
    inputs: {
      "auth.service": createRefusingAuthService(),
      "runtime.config": config,
      "runtime.env": { APP_ENV: "test" },
      "runtime.fastify": app,
      "runtime.logger": silentLogger
    },
    providers: [EventProvider, ActionProvider, HttpProvider, AuthFeature, AuthWebFeature]
  });
  await runtime.start();
  t.after(async () => {
    await runtime.shutdown();
    await app.close();
  });
  return app;
}

async function signInAttempts(app, count, remoteAddress = "203.0.113.7") {
  const statuses = [];
  let lastResponse = null;
  for (let attempt = 0; attempt < count; attempt += 1) {
    lastResponse = await app.inject({
      method: "POST",
      url: "/api/login",
      remoteAddress,
      payload: { email: "ada@example.com", password: `guess number ${attempt}` }
    });
    statuses.push(lastResponse.statusCode);
  }
  return { statuses, lastResponse };
}

test("25 rapid wrong-password sign-ins from one address are refused after the login limit", async (t) => {
  const app = await startAuthWeb(t);
  const { statuses, lastResponse } = await signInAttempts(app, 25);

  const allowed = DEFAULT_AUTH_RATE_LIMITS.login.max;
  assert.deepEqual(statuses.slice(0, allowed), Array(allowed).fill(401));
  assert.deepEqual(statuses.slice(allowed), Array(25 - allowed).fill(429));
  assert.equal(lastResponse.json().code, "kernel.http.rateLimited");
  assert.ok(Number(lastResponse.headers["retry-after"]) > 0);
});

test("config.auth.rateLimits changes a route's limit, and false removes it", async (t) => {
  const tighter = await startAuthWeb(t, { auth: { rateLimits: { login: { max: 3 } } } });
  assert.deepEqual((await signInAttempts(tighter, 5)).statuses, [401, 401, 401, 429, 429]);

  const unlimited = await startAuthWeb(t, { auth: { rateLimits: { login: false } } });
  assert.deepEqual((await signInAttempts(unlimited, 15)).statuses, Array(15).fill(401));
});

test("a misspelt or malformed rate limit override stops startup", () => {
  assert.throws(() => resolveAuthRateLimits({ auth: { rateLimits: { signIn: { max: 3 } } } }),
    /config\.auth\.rateLimits\.signIn names no auth route/u);
  assert.throws(() => resolveAuthRateLimits({ auth: { rateLimits: { login: 3 } } }),
    /config\.auth\.rateLimits\.login must be \{ max, timeWindow \} or false/u);
  assert.throws(() => resolveAuthRateLimits({ auth: { rateLimits: [] } }),
    /config\.auth\.rateLimits must be an object/u);
  assert.equal(resolveAuthRateLimits({}).login, DEFAULT_AUTH_RATE_LIMITS.login);
});

test("an app's refresh and sign-out, public and each a token lookup, are refused past their limit from one address", async (t) => {
  const app = await startAuthWeb(t);
  for (const [path, limit] of [["/api/session/app/refresh", DEFAULT_AUTH_RATE_LIMITS.appSessionRefresh], ["/api/session/app/revoke", DEFAULT_AUTH_RATE_LIMITS.appSessionRevoke]]) {
    assert.ok(limit?.max > 0, `${path} has a limit`);
    const statuses = [];
    let last = null;
    for (let attempt = 0; attempt < limit.max + 5; attempt += 1) {
      last = await app.inject({
        method: "POST",
        url: path,
        remoteAddress: "203.0.113.9",
        headers: { "x-jskit-client": "app", origin: "capacitor://localhost" },
        payload: { refreshToken: `guess-${attempt}` }
      });
      statuses.push(last.statusCode);
    }
    assert.equal(statuses.slice(0, limit.max).includes(429), false, path);
    assert.deepEqual(statuses.slice(limit.max), Array(5).fill(429), path);
    assert.equal(last.json().code, "kernel.http.rateLimited");
  }
});

test("password reset requests from one address are refused past their limit, each allowed one answered the same, with or without an account", async (t) => {
  const app = await startAuthWeb(t);
  const limit = DEFAULT_AUTH_RATE_LIMITS.passwordForgot;
  assert.ok(limit?.max > 0, "a password reset request has a limit");
  const answers = [];
  for (let attempt = 0; attempt < limit.max + 3; attempt += 1) {
    const response = await app.inject({
      method: "POST",
      url: "/api/password/forgot",
      remoteAddress: "203.0.113.11",
      payload: { email: attempt % 2 === 0 ? "ada@example.com" : `nobody-${attempt}@example.com` }
    });
    answers.push([response.statusCode, response.json().message ?? response.json().code]);
  }
  const same = [200, "If an account exists for that email, password reset instructions have been sent."];
  assert.deepEqual(answers.slice(0, limit.max), Array(limit.max).fill(same));
  assert.deepEqual(answers.slice(limit.max), Array(3).fill([429, "kernel.http.rateLimited"]));
});

test("a waiting tab's status reads and a link's inspection are refused past their limit from one address", async (t) => {
  const app = await startAuthWeb(t);
  for (const [path, limit, payload] of [
    ["/api/register/confirmation/status", DEFAULT_AUTH_RATE_LIMITS.registerConfirmationStatus, { email: "ada@example.com", pendingRegistration: "handle" }],
    ["/api/register/confirmation/inspect", DEFAULT_AUTH_RATE_LIMITS.registerConfirmationInspect, { token: "link-code" }]
  ]) {
    assert.ok(limit?.max > 0, `${path} has a limit`);
    const statuses = [];
    let last = null;
    for (let attempt = 0; attempt < limit.max + 2; attempt += 1) {
      last = await app.inject({ method: "POST", url: path, remoteAddress: "203.0.113.11", payload });
      statuses.push(last.statusCode);
    }
    assert.deepEqual(statuses, [...Array(limit.max).fill(200), 429, 429], path);
    assert.equal(last.json().code, "kernel.http.rateLimited", path);
    const other = await app.inject({ method: "POST", url: path, remoteAddress: "198.51.100.11", payload });
    assert.deepEqual(other.json(), { ok: true, status: "expired" }, path);
  }
});

// Mercbot's resend limit of an hour said "Try again in 3540 seconds.": the route's refusal words an hour's wait in hours.
test("a confirmation resend over an hour-long limit is refused with the wait in hours", async (t) => {
  const app = await startAuthWeb(t, { auth: { rateLimits: { registerConfirmationResend: { max: 1, timeWindow: "1 hour" } } } });
  const resend = () => app.inject({
    method: "POST",
    url: "/api/register/confirmation/resend",
    remoteAddress: "203.0.113.13",
    payload: { email: "ada@example.com" }
  });
  assert.notEqual((await resend()).statusCode, 429);
  const refused = await resend();
  assert.equal(refused.statusCode, 429);
  assert.equal(refused.headers["retry-after"], "3600");
  const { error, code, params, messageCode, messageParams } = refused.json();
  assert.deepEqual({ error, code, params, messageCode, messageParams }, {
    error: "Too many requests. Try again in 1 hour.",
    code: "kernel.http.rateLimited",
    params: { count: 1, unit: "hour", retryAfterSeconds: 3600 },
    messageCode: "kernel.http.rateLimitedHours",
    messageParams: { count: 1, unit: "hour", retryAfterSeconds: 3600 }
  });
});

test("Sign in with Apple's callback and notifications are refused past their limit from one address", async (t) => {
  const app = await startAuthWeb(t);
  for (const [url, limit, form] of [
    ["/api/oauth/apple/callback", DEFAULT_AUTH_RATE_LIMITS.appleCallback, { code: "c1", state: "s1" }],
    ["/api/oauth/apple/notifications", DEFAULT_AUTH_RATE_LIMITS.appleNotifications, { payload: "signed.jwt.here" }]
  ]) {
    assert.ok(limit?.max > 0, `${url} has a limit`);
    const statuses = [];
    let last = null;
    for (let attempt = 0; attempt < limit.max + 2; attempt += 1) {
      last = await app.inject({
        method: "POST",
        url,
        remoteAddress: "203.0.113.21",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        payload: new URLSearchParams(form).toString()
      });
      statuses.push(last.statusCode);
    }
    assert.equal(statuses.slice(0, limit.max).includes(429), false, url);
    assert.deepEqual(statuses.slice(limit.max), [429, 429], url);
    assert.equal(last.json().code, "kernel.http.rateLimited", url);
  }
});

test("an override the route limiter cannot honour exactly stops startup", () => {
  for (const [override, message] of [
    [{ max: 0 }, /config\.auth\.rateLimits\.passSignIn\.max must be a positive integer/u],
    [{ max: "5" }, /config\.auth\.rateLimits\.passSignIn\.max must be a positive integer/u],
    [{ timeWindow: "soon" }, /config\.auth\.rateLimits\.passSignIn\.timeWindow must be milliseconds or text such as "1 minute"/u],
    [{ max: 5, keyGenerator: () => "everyone" }, /config\.auth\.rateLimits\.passSignIn must be \{ max, timeWindow \} or false/u],
    [{ allowList: ["203.0.113.7"] }, /config\.auth\.rateLimits\.passSignIn must be \{ max, timeWindow \} or false/u]
  ]) {
    assert.throws(() => resolveAuthRateLimits({ auth: { rateLimits: { passSignIn: override } } }), message);
  }
  assert.deepEqual(resolveAuthRateLimits({ auth: { rateLimits: { passSignIn: { max: 5, timeWindow: 30_000 } } } }).passSignIn,
    { max: 5, timeWindow: 30_000 });
  assert.deepEqual(resolveAuthRateLimits({ auth: { rateLimits: { passSignIn: { timeWindow: "30 seconds" } } } }).passSignIn,
    { max: 20, timeWindow: "30 seconds" });
});
