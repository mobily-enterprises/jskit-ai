import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";

import english from "../../locales/en.json" with { type: "json" };
import { catalogMessage, formatMessage, messageKeyForCode } from "../../shared/i18n/index.js";
import { ActionProvider } from "../actions/actionProvider.js";
import { EventProvider } from "../runtime/EventProvider.js";
import { silentLogger } from "../runtime/logger.js";
import { createCapabilityRuntime } from "../../shared/capabilities/runtime.js";
import { defineFeature } from "../features/defineFeature.js";
import { HttpProvider } from "./HttpProvider.js";
import { createProcessRateLimits } from "./processRateLimits.js";
import { createRouter } from "./lib/router.js";
import { buildRateLimitedError, normalizeRouteRateLimit } from "./lib/routeRateLimits.js";
import { resolveTrustedProxies } from "./trustedProxies.js";
import { resolveClientIpAddress } from "../runtime/requestUrl.js";

/**
 * A started runtime whose feature registers each route through runtime.http, as
 * every JSKIT package does, on a real Fastify instance, with `env` as its runtime.env when given.
 */
async function startRoutes(t, register, fastifyOptions = {}, env = null) {
  const app = Fastify(fastifyOptions);
  const feature = defineFeature({
    id: "feature.rate-limit-proof",
    domain: "rate-limit-proof",
    requires: { http: "runtime.http" },
    setup({ http }) {
      register(http.router);
      return {};
    }
  });
  const runtime = createCapabilityRuntime({
    inputs: { "runtime.logger": silentLogger, "runtime.fastify": app, ...(env ? { "runtime.env": env } : {}) },
    providers: [EventProvider, ActionProvider, HttpProvider, feature]
  });
  await runtime.start();
  t.after(async () => {
    await runtime.shutdown();
    await app.close();
  });
  return app;
}

test("a route's declared rateLimit refuses the requests over it with a coded 429 and Retry-After", async (t) => {
  const app = await startRoutes(t, (router) => {
    router.post("/api/limited", { rateLimit: { max: 2, timeWindow: "30 seconds" } }, async () => ({ ok: true }));
    router.post("/api/unlimited", {}, async () => ({ ok: true }));
  });

  assert.equal((await app.inject({ method: "POST", url: "/api/limited" })).statusCode, 200);
  assert.equal((await app.inject({ method: "POST", url: "/api/limited" })).statusCode, 200);
  const refused = await app.inject({ method: "POST", url: "/api/limited" });
  assert.equal(refused.statusCode, 429);
  const retryAfter = Number(refused.headers["retry-after"]);
  assert.ok(retryAfter > 0 && retryAfter <= 30, `Retry-After ${refused.headers["retry-after"]}`);
  const payload = refused.json();
  assert.equal(payload.code, "kernel.http.rateLimited");
  assert.deepEqual(payload.params, { count: retryAfter, unit: "second", retryAfterSeconds: retryAfter });
  assert.equal(payload.messageCode, undefined);
  const template = catalogMessage(english, messageKeyForCode(payload.code));
  assert.equal(formatMessage(template, payload.params), payload.error);

  // Each route counts on its own, and a route without a limit has none.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    assert.equal((await app.inject({ method: "POST", url: "/api/unlimited" })).statusCode, 200);
  }
});

// A 24-hour window refused with "Try again in 86391 seconds.": a long wait is worded in minutes or hours, under
// kernel.http.rateLimited still, with a messageCode for its own sentence and the seconds in params.retryAfterSeconds.
test("a long wait is worded in minutes or hours, and its params give the unit and the seconds to wait", async (t) => {
  const app = await startRoutes(t, (router) => {
    router.post("/api/daily", { rateLimit: { max: 1, timeWindow: "24 hours" } }, async () => ({ ok: true }));
    router.post("/api/hourly", { rateLimit: { max: 1, timeWindow: "10 minutes" } }, async () => ({ ok: true }));
  });

  const expectations = [
    { url: "/api/daily", unit: "hour", count: 24, messageCode: "kernel.http.rateLimitedHours", error: "Too many requests. Try again in 24 hours." },
    { url: "/api/hourly", unit: "minute", count: 10, messageCode: "kernel.http.rateLimitedMinutes", error: "Too many requests. Try again in 10 minutes." }
  ];
  for (const expected of expectations) {
    assert.equal((await app.inject({ method: "POST", url: expected.url })).statusCode, 200);
    const refused = await app.inject({ method: "POST", url: expected.url });
    assert.equal(refused.statusCode, 429);
    const retryAfter = Number(refused.headers["retry-after"]);
    const payload = refused.json();
    assert.equal(payload.code, "kernel.http.rateLimited");
    assert.equal(payload.error, expected.error);
    assert.deepEqual(payload.params, { count: expected.count, unit: expected.unit, retryAfterSeconds: retryAfter });
    assert.equal(payload.messageCode, expected.messageCode);
    assert.deepEqual(payload.messageParams, payload.params);
    const template = catalogMessage(english, messageKeyForCode(payload.messageCode));
    assert.equal(formatMessage(template, payload.messageParams), payload.error);
  }
  assert.equal(formatMessage(catalogMessage(english, "jskit.kernel.http.rateLimitedHours"), { count: 1 }),
    "Too many requests. Try again in 1 hour.");
  assert.equal(formatMessage(catalogMessage(english, "jskit.kernel.http.rateLimitedMinutes"), { count: 1 }),
    "Too many requests. Try again in 1 minute.");
});

// "Try again in 3540 seconds." for a resend limit of an hour: a wait under a minute is worded in seconds, one under an
// hour in minutes and one of an hour or more in hours, each rounded up, never earlier than Retry-After.
test("a wait is worded in seconds under a minute, in minutes under an hour and in hours from an hour", () => {
  for (const [seconds, unit, count, messageCode, error] of [
    [1, "second", 1, undefined, "Too many requests. Try again in 1 second."],
    [59, "second", 59, undefined, "Too many requests. Try again in 59 seconds."],
    [60, "minute", 1, "kernel.http.rateLimitedMinutes", "Too many requests. Try again in 1 minute."],
    [61, "minute", 2, "kernel.http.rateLimitedMinutes", "Too many requests. Try again in 2 minutes."],
    [3540, "minute", 59, "kernel.http.rateLimitedMinutes", "Too many requests. Try again in 59 minutes."],
    [3599, "minute", 60, "kernel.http.rateLimitedMinutes", "Too many requests. Try again in 60 minutes."],
    [3600, "hour", 1, "kernel.http.rateLimitedHours", "Too many requests. Try again in 1 hour."],
    [3601, "hour", 2, "kernel.http.rateLimitedHours", "Too many requests. Try again in 2 hours."],
    [7200, "hour", 2, "kernel.http.rateLimitedHours", "Too many requests. Try again in 2 hours."]
  ]) {
    // The limiter's ttl is the milliseconds left, which round up to the seconds Retry-After gives.
    const refusal = buildRateLimitedError(null, { ttl: seconds * 1000 - 400 });
    assert.equal(refusal.status, 429, `${seconds} s`);
    assert.equal(refusal.code, "kernel.http.rateLimited", `${seconds} s`);
    assert.equal(refusal.message, error, `${seconds} s`);
    assert.deepEqual(refusal.params, { count, unit, retryAfterSeconds: seconds }, `${seconds} s`);
    assert.equal(refusal.messageCode, messageCode, `${seconds} s`);
    // An application's locale words it from the code its sentence is under: the messageCode, else the code.
    const template = catalogMessage(english, messageKeyForCode(messageCode ?? refusal.code));
    assert.equal(formatMessage(template, refusal.params), error, `${seconds} s`);
  }
});

test("each client address has its own count", async (t) => {
  const app = await startRoutes(t, (router) => {
    router.post("/api/limited", { rateLimit: { max: 1, timeWindow: 60_000 } }, async () => ({ ok: true }));
  });

  assert.equal((await app.inject({ method: "POST", url: "/api/limited", remoteAddress: "10.0.0.1" })).statusCode, 200);
  assert.equal((await app.inject({ method: "POST", url: "/api/limited", remoteAddress: "10.0.0.1" })).statusCode, 429);
  assert.equal((await app.inject({ method: "POST", url: "/api/limited", remoteAddress: "10.0.0.2" })).statusCode, 200);
});

// An IPv6 client is given a whole /64 network and can send each request from another address in it, so a route's
// limit counts the network; an IPv4 address, or one written IPv4-mapped, counts alone.
test("an IPv6 client's count is its /64 network's, and an IPv4-mapped address counts as its IPv4 address", async (t) => {
  const app = await startRoutes(t, (router) => {
    router.post("/api/limited", { rateLimit: { max: 1, timeWindow: 60_000 } }, async () => ({ ok: true }));
  });
  const send = (remoteAddress) => app.inject({ method: "POST", url: "/api/limited", remoteAddress }).then((response) => response.statusCode);

  assert.equal(await send("2001:db8::1"), 200);
  assert.equal(await send("2001:db8::2"), 429);
  assert.equal(await send("2001:DB8:0:0:ffff::9"), 429);
  assert.equal(await send("2001:db8:0:1::1"), 200);
  assert.equal(await send("10.0.0.7"), 200);
  assert.equal(await send("::ffff:10.0.0.7"), 429);
});

// The limiter's own in-memory store answered every concurrent hit with one shared record, which the last hit had
// already counted, so hits sent at once were all refused.
test("hits sent at once to one server all count, and exactly the limit is let through", async (t) => {
  const app = await startRoutes(t, (router) => {
    router.post("/api/limited", { rateLimit: { max: 3, timeWindow: 60_000 } }, async () => ({ ok: true }));
  });
  const statuses = await Promise.all(Array.from({ length: 6 }, () =>
    app.inject({ method: "POST", url: "/api/limited", remoteAddress: "10.0.0.3" }).then((response) => response.statusCode)));
  assert.deepEqual(statuses.toSorted(), [200, 200, 200, 429, 429, 429]);
});

test("a window that ended starts again at the next hit", async () => {
  let current = 1_000;
  const rateLimits = createProcessRateLimits({ now: () => current });
  assert.deepEqual(await rateLimits.hit("POST /api/limited 10.0.0.4", 60_000), { hits: 1, ttlMs: 60_000 });
  current += 59_999;
  assert.deepEqual(await rateLimits.hit("POST /api/limited 10.0.0.4", 60_000), { hits: 2, ttlMs: 1 });
  current += 1;
  assert.deepEqual(await rateLimits.hit("POST /api/limited 10.0.0.4", 60_000), { hits: 1, ttlMs: 60_000 });
});

// Every test of one Playwright worker reaches its browser test server from the same address, 127.0.0.1, as a different
// person each time: an app whose tests sign in their own members met auth's 10 sign-ins a minute there.
test("a browser test server counts no client's requests against a route's limit; another test server still does", async (t) => {
  const register = (router) => {
    router.post("/api/limited", { rateLimit: { max: 2, timeWindow: "1 minute" } }, async () => ({ ok: true }));
  };
  const browserTestServer = await startRoutes(t, register, {}, { APP_ENV: "test", JSKIT_BROWSER_TEST_SERVER: "1" });
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const response = await browserTestServer.inject({ method: "POST", url: "/api/limited", remoteAddress: "127.0.0.1" });
    assert.equal(response.statusCode, 200, `request ${attempt} from the worker's address`);
  }

  const testServer = await startRoutes(t, register, {}, { APP_ENV: "test" });
  const statuses = [];
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    statuses.push((await testServer.inject({ method: "POST", url: "/api/limited", remoteAddress: "127.0.0.1" })).statusCode);
  }
  assert.deepEqual(statuses, [200, 200, 429]);
});

// A server created with trustProxy: resolveTrustedProxies(env) counts each client behind the proxies TRUSTED_PROXIES
// names, and a client's own X-Forwarded-For changes neither its address nor its count.
test("behind a named proxy each client has its own count, and a client forging X-Forwarded-For stays limited", async (t) => {
  const app = await startRoutes(t, (router) => {
    router.post("/api/limited", { rateLimit: { max: 1, timeWindow: 60_000 } }, async (request, reply) => {
      reply.header("x-seen-ip", request.ip).header("x-seen-client", resolveClientIpAddress(request));
      return { ok: true };
    });
  }, { trustProxy: resolveTrustedProxies({ TRUSTED_PROXIES: "10.0.0.5" }) });
  // The address the server saw, and the one resolveClientIpAddress records.
  const seen = (response) => ({ ip: response.headers["x-seen-ip"], client: response.headers["x-seen-client"] });
  const send = (remoteAddress, forwardedFor) => app.inject({
    method: "POST",
    url: "/api/limited",
    remoteAddress,
    headers: forwardedFor ? { "x-forwarded-for": forwardedFor } : {}
  });

  const direct = await send("203.0.113.9", "198.51.100.1");
  assert.equal(direct.statusCode, 200);
  assert.deepEqual(seen(direct), { ip: "203.0.113.9", client: "203.0.113.9" });
  assert.equal((await send("203.0.113.9", "198.51.100.2")).statusCode, 429, "a new forged address is still the same client");

  const proxied = await send("10.0.0.5", "198.51.100.7");
  assert.equal(proxied.statusCode, 200);
  assert.deepEqual(seen(proxied), { ip: "198.51.100.7", client: "198.51.100.7" });
  const other = await send("10.0.0.5", "198.51.100.8");
  assert.equal(other.statusCode, 200, "another client behind the proxy has its own count");
  assert.equal(seen(other).ip, "198.51.100.8");
  assert.equal((await send("10.0.0.5", "198.51.100.7")).statusCode, 429);
  // A client that prepends an address before the proxy adds its own is still the address the proxy saw.
  const prepended = await send("10.0.0.5", "192.0.2.50, 198.51.100.9");
  assert.equal(seen(prepended).ip, "198.51.100.9");
});

test("without TRUSTED_PROXIES only a proxy on the same machine is believed", async (t) => {
  const app = await startRoutes(t, (router) => {
    router.get("/api/address", {}, async (request, reply) => {
      reply.header("x-seen-ip", request.ip);
      return { ok: true };
    });
  }, { trustProxy: resolveTrustedProxies({}) });
  const addressOf = async (remoteAddress) => (await app.inject({
    method: "GET",
    url: "/api/address",
    remoteAddress,
    headers: { "x-forwarded-for": "198.51.100.20" }
  })).headers["x-seen-ip"];

  assert.equal(await addressOf("127.0.0.1"), "198.51.100.20");
  assert.equal(await addressOf("::1"), "198.51.100.20");
  assert.equal(await addressOf("10.0.0.5"), "10.0.0.5");
  assert.equal(await addressOf("203.0.113.9"), "203.0.113.9");
});

// On mobilynet the edge connects from the address MOBILYNET_EDGE_ADDRESSES names (the host's bridge address), and
// the other machines on the same bridge are not the edge.
test("without TRUSTED_PROXIES the edge MOBILYNET_EDGE_ADDRESSES names is believed, and no other machine", async (t) => {
  const app = await startRoutes(t, (router) => {
    router.get("/api/address", {}, async (request, reply) => {
      reply.header("x-seen-ip", request.ip);
      return { ok: true };
    });
  }, { trustProxy: resolveTrustedProxies({ MOBILYNET_EDGE_ADDRESSES: "10.64.3.1,fd64:0:0:3::1" }) });
  const addressOf = async (remoteAddress) => (await app.inject({
    method: "GET",
    url: "/api/address",
    remoteAddress,
    headers: { "x-forwarded-for": "198.51.100.20" }
  })).headers["x-seen-ip"];

  assert.equal(await addressOf("10.64.3.1"), "198.51.100.20");
  assert.equal(await addressOf("fd64:0:0:3::1"), "198.51.100.20");
  assert.equal(await addressOf("127.0.0.1"), "198.51.100.20");
  assert.equal(await addressOf("10.64.3.7"), "10.64.3.7");
  assert.equal(await addressOf("fd64:0:0:3::7"), "fd64:0:0:3::7");
  assert.equal(await addressOf("203.0.113.9"), "203.0.113.9");
});

test("a malformed rateLimit, or one hidden in config, stops the route's definition", () => {
  const router = createRouter();
  const handler = async () => ({});
  assert.throws(() => router.post("/a", { rateLimit: { max: 0, timeWindow: "1 minute" } }, handler),
    /rateLimit\.max must be a positive integer/u);
  assert.throws(() => router.post("/b", { rateLimit: { max: 3, timeWindow: "soon" } }, handler),
    /rateLimit\.timeWindow must be milliseconds/u);
  assert.throws(() => router.post("/c", { rateLimit: { max: 3, timeWindow: "1 minute", ban: 2 } }, handler),
    /rateLimit must be \{ max, timeWindow \}/u);
  assert.throws(() => router.post("/d", { config: { rateLimit: { max: 3, timeWindow: "1 minute" } } }, handler),
    /declare rateLimit on the route instead/u);
  assert.equal(router.list().length, 0);
});

test("a rate limit checked for a caller other than a route names that caller's subject in each refusal", () => {
  const subject = "config.auth.rateLimits.login";
  for (const [value, message] of [
    [{ max: 3, timeWindow: "1 minute", keyGenerator: () => "everyone" }, "config.auth.rateLimits.login must be { max, timeWindow }."],
    [{ max: 0, timeWindow: "1 minute" }, "config.auth.rateLimits.login.max must be a positive integer."],
    [{ max: 3, timeWindow: "soon" }, 'config.auth.rateLimits.login.timeWindow must be milliseconds or text such as "1 minute".'],
    [{ max: 3, timeWindow: ["1 minute"] }, 'config.auth.rateLimits.login.timeWindow must be milliseconds or text such as "1 minute".']
  ]) {
    assert.throws(() => normalizeRouteRateLimit(value, "POST /api/login", subject), { message });
  }
  assert.throws(() => normalizeRouteRateLimit({ max: 0, timeWindow: "1 minute" }, "POST /api/login"),
    { message: "Route POST /api/login rateLimit.max must be a positive integer." });
  assert.deepEqual(normalizeRouteRateLimit({ max: 3, timeWindow: "30 seconds" }, "POST /api/login", subject),
    { max: 3, timeWindowMs: 30_000 });
});
