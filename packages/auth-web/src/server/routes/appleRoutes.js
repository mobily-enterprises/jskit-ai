import { AUTH_PATHS } from "@jskit-ai/auth-core/shared/authPaths";
import { FORM_CONTENT_TYPE, parseForm } from "./formBody.js";
import { formRouteRateLimitConfig } from "../authRateLimits.js";

const MAX_FORM_BYTES = 16 * 1024;
// What Apple's form_post may carry on to the login page, which completes the sign-in as for any provider.
const CALLBACK_FIELDS = Object.freeze(["code", "state", "user", "error"]);

/**
 * Sign in with Apple's two routes, in a Fastify scope of their own so the form parser applies to them alone:
 * `POST /api/oauth/apple/callback`, where Apple's form_post lands (it sends the browser on to the login page, which
 * completes the sign-in with its attempt cookie, as for every provider), and `POST /api/oauth/apple/notifications`,
 * Apple's server-to-server notifications. Both are public and take no CSRF token: Apple sends them, signed by its own
 * means (the attempt's state, and the notification's signature). Each is limited per client address
 * (`config.auth.rateLimits.appleCallback` and `appleNotifications`).
 * @param {import("@jskit-ai/kernel/server/types").RuntimeFastify} fastify
 * @param {{
 *   service: import("../services/AuthWebService.js").AuthWebService,
 *   rateLimits?: { appleCallback?: { max: number, timeWindow: string | number } | null, appleNotifications?: { max: number, timeWindow: string | number } | null }
 * }} dependencies `rateLimits`: the resolved auth rate limits; without them the routes are unlimited.
 */
async function registerAppleRoutes(fastify, { service, rateLimits = {} }) {
  const callbackLimit = formRouteRateLimitConfig(fastify, {
    name: "appleCallback",
    route: "Sign in with Apple's callback",
    rateLimit: rateLimits.appleCallback
  });
  const notificationsLimit = formRouteRateLimitConfig(fastify, {
    name: "appleNotifications",
    route: "Sign in with Apple's notifications",
    rateLimit: rateLimits.appleNotifications
  });
  await fastify.register(async (scope) => {
    scope.addContentTypeParser(FORM_CONTENT_TYPE, { parseAs: "string", bodyLimit: MAX_FORM_BYTES }, parseForm);
    const config = { authPolicy: "public", csrfProtection: false };
    scope.post(AUTH_PATHS.APPLE_CALLBACK, { config: { ...config, ...callbackLimit } }, async function appleCallback(request, reply) {
      reply.header("Cache-Control", "no-store");
      const form = /** @type {Record<string, unknown>} */ (request.body || {});
      const onward = new URLSearchParams();
      for (const field of CALLBACK_FIELDS) {
        if (form[field]) onward.set(field, String(form[field]));
      }
      return reply.redirect(`/auth/login?${onward}`, 303);
    });
    scope.post(AUTH_PATHS.APPLE_NOTIFICATIONS, { config: { ...config, ...notificationsLimit } }, async function appleNotification(request, reply) {
      const body = /** @type {{ payload?: unknown }} */ (request.body || {});
      return reply.code(200).send(await service.appleNotification(String(body.payload || "")));
    });
  });
}

export { registerAppleRoutes };
