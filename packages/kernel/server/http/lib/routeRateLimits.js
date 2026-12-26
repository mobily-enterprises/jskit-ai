import { isRecord } from "../../../shared/support/normalize.js";
import { AppError } from "../../runtime/errors.js";
import { RouteDefinitionError } from "./errors.js";

const RATE_LIMIT_KEYS = Object.freeze(["max", "timeWindow"]);
const TIME_WINDOW_UNITS_MS = Object.freeze({
  millisecond: 1,
  second: 1000,
  minute: 60_000,
  hour: 3_600_000
});
const TIME_WINDOW_PATTERN = /^(\d+)\s*(millisecond|second|minute|hour)s?$/u;

/**
 * A time window in milliseconds: a positive integer, or text such as "1 minute"
 * or "30 seconds". Anything else is 0.
 * @param {unknown} timeWindow
 */
function toTimeWindowMs(timeWindow) {
  if (Number.isInteger(timeWindow) && Number(timeWindow) > 0) {
    return Number(timeWindow);
  }
  if (typeof timeWindow !== "string") {
    return 0;
  }
  const match = TIME_WINDOW_PATTERN.exec(timeWindow.trim().toLowerCase());
  return match ? Number(match[1]) * TIME_WINDOW_UNITS_MS[match[2]] : 0;
}

/**
 * A route's `rateLimit`, checked when the route is defined: at most `max`
 * requests from one client address in each `timeWindow`. An IPv6 client counts
 * by its /64 network, which it can send each request from another address of,
 * and an IPv4-mapped address as its IPv4 address (@fastify/rate-limit's own key).
 * @param {unknown} value `{ max, timeWindow }`, or nothing for a route without a limit.
 * @param {string} routeLabel
 * @param {string} [subject] What each refusal names: the route's `rateLimit` unless a caller checking a limit of its
 *   own (a config entry) names that instead.
 * @returns {Readonly<{ max: number, timeWindowMs: number }> | null}
 */
function normalizeRouteRateLimit(value, routeLabel, subject = `Route ${routeLabel} rateLimit`) {
  if (value == null) {
    return null;
  }
  if (!isRecord(value) || Object.keys(value).some((key) => !RATE_LIMIT_KEYS.includes(key))) {
    throw new RouteDefinitionError(`${subject} must be { max, timeWindow }.`);
  }
  if (!Number.isInteger(value.max) || value.max < 1) {
    throw new RouteDefinitionError(`${subject}.max must be a positive integer.`);
  }
  const timeWindowMs = toTimeWindowMs(value.timeWindow);
  if (timeWindowMs < 1) {
    throw new RouteDefinitionError(`${subject}.timeWindow must be milliseconds or text such as "1 minute".`);
  }
  return Object.freeze({
    max: value.max,
    timeWindowMs
  });
}

// The unit a wait is worded in: the first whose seconds the wait reaches, with the messageCode of its own sentence. A
// wait under a minute is in seconds, one under an hour in minutes, and a longer one in hours.
const RATE_LIMIT_WAIT_UNITS = Object.freeze([
  Object.freeze({ unit: "hour", fromSeconds: 3600, seconds: 3600, messageCode: "kernel.http.rateLimitedHours" }),
  Object.freeze({ unit: "minute", fromSeconds: 60, seconds: 60, messageCode: "kernel.http.rateLimitedMinutes" }),
  Object.freeze({ unit: "second", fromSeconds: 0, seconds: 1, messageCode: "" })
]);

/**
 * The refusal of a request over its route's limit, under the code `kernel.http.rateLimited`. A wait under a minute is
 * worded in seconds; one under an hour in minutes and a longer one in hours, rounded up, so never earlier than
 * Retry-After, each with the messageCode of its own sentence. `params.count` is
 * the wait in `params.unit` ("second", "minute" or "hour") and `params.retryAfterSeconds` the seconds to wait, which
 * the limiter also sends as the Retry-After header.
 * @param {unknown} _request
 * @param {{ ttl: number }} limit
 */
function buildRateLimitedError(_request, { ttl }) {
  const retryAfterSeconds = Math.max(1, Math.ceil(Number(ttl) / 1000));
  const { unit, seconds, messageCode } = RATE_LIMIT_WAIT_UNITS.find((entry) => retryAfterSeconds >= entry.fromSeconds);
  const params = { count: Math.ceil(retryAfterSeconds / seconds), unit, retryAfterSeconds };
  return new AppError(429, `Too many requests. Try again in ${params.count} ${params.count === 1 ? unit : `${unit}s`}.`, {
    code: "kernel.http.rateLimited",
    params,
    messageCode,
    messageParams: params
  });
}

// Lets every request through, counting none.
const countsNone = () => true;

/**
 * The `store` the limiter counts in: each limited route's store (the limiter's `child()` of it for the route) counts a
 * client address's hits in `rateLimits`, under a bucket naming the route and the address, so routes count apart.
 * @param {import("../../types.js").RuntimeHttpRateLimits} rateLimits
 */
function buildRateLimitStore(rateLimits) {
  /**
   * The limiter constructs a store with `new` and the route's merged options; its `routeInfo` names the route.
   * @param {{ routeInfo?: { method?: string | string[], url?: string } }} options
   */
  function RateLimitStore({ routeInfo = {} }) {
    const route = `${[routeInfo.method ?? ""].flat().join(",")} ${routeInfo.url ?? ""}`;
    return Object.freeze({
      incr(key, done, timeWindow) {
        rateLimits.hit(`${route} ${key}`, timeWindow).then(
          ({ hits, ttlMs }) => done(null, { current: hits, ttl: ttlMs }),
          (error) => done(error)
        );
      },
      child: (routeOptions) => new RateLimitStore(routeOptions)
    });
  }
  return RateLimitStore;
}

/**
 * Registers the limiter that enforces routes' `rateLimit`, before the routes
 * themselves, when any route declares one. Each limited route counts the
 * requests of each client address on its own, in `rateLimits`: the counts the
 * application's servers share when a package provides them, otherwise this
 * process's own. On a server whose clients all share one address
 * (`sharedAddress`: a browser test server, which every test of its Playwright
 * worker reaches from 127.0.0.1), an address is many people, so the limiter
 * counts none. The limiter is loaded only when a route has a limit, so
 * importing the kernel never loads a Fastify plugin.
 * @param {import("../../types.js").RuntimeFastify} fastify
 * @param {ReadonlyArray<{ rateLimit: { max: number, timeWindowMs: number } | null }>} routes
 * @param {{ rateLimits: import("../../types.js").RuntimeHttpRateLimits, sharedAddress: boolean }} options
 */
async function registerRouteRateLimiter(fastify, routes, { rateLimits, sharedAddress }) {
  if (!routes.some((route) => route.rateLimit)) {
    return;
  }
  const { default: fastifyRateLimit } = await import("@fastify/rate-limit");
  await fastify.register(fastifyRateLimit, {
    global: false,
    store: buildRateLimitStore(rateLimits),
    errorResponseBuilder: buildRateLimitedError,
    ...(sharedAddress ? { allowList: countsNone } : {})
  });
}

/**
 * The Fastify route config that applies a route's limit.
 * @param {{ max: number, timeWindowMs: number } | null} rateLimit
 */
function rateLimitRouteConfig(rateLimit) {
  return rateLimit ? { rateLimit: { max: rateLimit.max, timeWindow: rateLimit.timeWindowMs } } : {};
}

export { buildRateLimitedError, normalizeRouteRateLimit, rateLimitRouteConfig, registerRouteRateLimiter };
