import { isRecord } from "@jskit-ai/kernel/shared/support/normalize";

/**
 * The auth routes' default rate limits, per client address. Sign-in and the
 * second factor also limit failed attempts per account, in the provider; these
 * limits bound how fast one address can try anything at all.
 */
const DEFAULT_AUTH_RATE_LIMITS = Object.freeze({
  register: Object.freeze({ max: 10, timeWindow: "1 minute" }),
  registerConfirmationResend: Object.freeze({ max: 5, timeWindow: "1 minute" }),
  registerConfirm: Object.freeze({ max: 10, timeWindow: "1 minute" }),
  // A waiting tab asks every few seconds whether its registration was confirmed.
  registerConfirmationStatus: Object.freeze({ max: 30, timeWindow: "1 minute" }),
  registerConfirmationInspect: Object.freeze({ max: 20, timeWindow: "1 minute" }),
  login: Object.freeze({ max: 10, timeWindow: "1 minute" }),
  loginOtpRequest: Object.freeze({ max: 10, timeWindow: "1 minute" }),
  loginOtpVerify: Object.freeze({ max: 10, timeWindow: "1 minute" }),
  passSignIn: Object.freeze({ max: 20, timeWindow: "1 minute" }),
  oauthStart: Object.freeze({ max: 20, timeWindow: "1 minute" }),
  oauthComplete: Object.freeze({ max: 20, timeWindow: "1 minute" }),
  // Sign in with Apple's form_post, which the browser brings, and Apple's own servers' account notifications.
  appleCallback: Object.freeze({ max: 20, timeWindow: "1 minute" }),
  appleNotifications: Object.freeze({ max: 60, timeWindow: "1 minute" }),
  devLoginAs: Object.freeze({ max: 30, timeWindow: "1 minute" }),
  passwordForgot: Object.freeze({ max: 5, timeWindow: "1 minute" }),
  passwordRecovery: Object.freeze({ max: 20, timeWindow: "1 minute" }),
  passwordReset: Object.freeze({ max: 20, timeWindow: "1 minute" }),
  appSessionRefresh: Object.freeze({ max: 30, timeWindow: "1 minute" }),
  appSessionRevoke: Object.freeze({ max: 30, timeWindow: "1 minute" }),
  sessionTicket: Object.freeze({ max: 60, timeWindow: "1 minute" }),
  sessionLink: Object.freeze({ max: 60, timeWindow: "1 minute" }),
  secondFactorSetup: Object.freeze({ max: 10, timeWindow: "1 minute" }),
  secondFactorSetupConfirm: Object.freeze({ max: 10, timeWindow: "1 minute" }),
  secondFactorVerify: Object.freeze({ max: 10, timeWindow: "1 minute" }),
  secondFactorRecoveryCodes: Object.freeze({ max: 5, timeWindow: "1 minute" }),
  secondFactorRemove: Object.freeze({ max: 5, timeWindow: "1 minute" }),
  emailChange: Object.freeze({ max: 5, timeWindow: "1 minute" }),
  emailChangeConfirm: Object.freeze({ max: 10, timeWindow: "1 minute" })
});

const RATE_LIMIT_FIELDS = Object.freeze(["max", "timeWindow"]);
const TIME_WINDOW_PATTERN = /^(\d+)\s*(?:millisecond|second|minute|hour)s?$/u;

/**
 * Checks a resolved limit as the kernel checks a route's `rateLimit` (routeRateLimits.js), since the form routes hand
 * theirs to the limiter directly: only `max`, a positive integer, and `timeWindow`, milliseconds or text such as
 * "1 minute". Any other field (the limiter's `allowList` or `keyGenerator`) would change whom the limit counts.
 * @param {string} name
 * @param {Record<string, unknown>} limit
 */
function assertRouteRateLimit(name, limit) {
  if (Object.keys(limit).some((field) => !RATE_LIMIT_FIELDS.includes(field))) {
    throw new Error(`config.auth.rateLimits.${name} must be { max, timeWindow } or false.`);
  }
  if (!Number.isInteger(limit.max) || limit.max < 1) {
    throw new Error(`config.auth.rateLimits.${name}.max must be a positive integer.`);
  }
  const { timeWindow } = limit;
  const textCount = Number(TIME_WINDOW_PATTERN.exec(String(timeWindow ?? "").trim().toLowerCase())?.[1] ?? 0);
  const validWindow = Number.isInteger(timeWindow) ? timeWindow > 0 : typeof timeWindow === "string" && textCount > 0;
  if (!validWindow) {
    throw new Error(`config.auth.rateLimits.${name}.timeWindow must be milliseconds or text such as "1 minute".`);
  }
}

/**
 * Each auth route's rate limit: its default, with the fields the application's
 * `config.auth.rateLimits.<route>` gives over it, or none when that is false.
 * A route name the defaults do not have, or a limit other than a positive
 * `max` and a readable `timeWindow`, stops startup, so a misspelt or malformed
 * override is never silently ignored or passed on.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeConfig} config
 * @returns {Readonly<Record<keyof typeof DEFAULT_AUTH_RATE_LIMITS, { max: number, timeWindow: string | number } | null>>}
 */
function resolveAuthRateLimits(config) {
  const configured = isRecord(config.auth) && config.auth.rateLimits !== undefined ? config.auth.rateLimits : {};
  if (!isRecord(configured)) {
    throw new Error("config.auth.rateLimits must be an object of route names.");
  }
  for (const name of Object.keys(configured)) {
    if (!Object.hasOwn(DEFAULT_AUTH_RATE_LIMITS, name)) {
      throw new Error(
        `config.auth.rateLimits.${name} names no auth route. Use one of: ${Object.keys(DEFAULT_AUTH_RATE_LIMITS).join(", ")}.`
      );
    }
  }
  const limits = {};
  for (const [name, defaultLimit] of Object.entries(DEFAULT_AUTH_RATE_LIMITS)) {
    const override = configured[name];
    if (override === false) {
      limits[name] = null;
    } else if (override === undefined) {
      limits[name] = defaultLimit;
    } else if (isRecord(override)) {
      const limit = { ...defaultLimit, ...override };
      assertRouteRateLimit(name, limit);
      limits[name] = Object.freeze(limit);
    } else {
      throw new Error(`config.auth.rateLimits.${name} must be { max, timeWindow } or false.`);
    }
  }
  return Object.freeze(limits);
}

/**
 * The Fastify route config that applies an auth limit to a route in a Fastify scope of its own (a form route, outside
 * runtime.http's router). runtime.http registers the limiter only while some route of its own has a limit; without it
 * the route would be silently unlimited, so that stops startup.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeFastify} fastify
 * @param {{ name: keyof typeof DEFAULT_AUTH_RATE_LIMITS, route: string, rateLimit?: { max: number, timeWindow: string | number } | null }} limit
 *   The limit's name, what its route does, as the startup error says it, and the limit.
 */
function formRouteRateLimitConfig(fastify, { name, route, rateLimit }) {
  if (!rateLimit) {
    return {};
  }
  if (!fastify.hasDecorator("rateLimit")) {
    throw new Error(`config.auth.rateLimits.${name} limits ${route}, and no route rate limiter is registered because no other route has a limit. Give another auth route a limit, or set ${name} to false.`);
  }
  return { rateLimit };
}

export { DEFAULT_AUTH_RATE_LIMITS, formRouteRateLimitConfig, resolveAuthRateLimits };
