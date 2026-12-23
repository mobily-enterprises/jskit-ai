import fastifyCookie from "@fastify/cookie";
import fastifyCsrfProtection from "@fastify/csrf-protection";
import { createConnectionTickets, createMemoryTicketStore } from "./connectionTickets.js";
import { LINK_PARAM, createSignedLinks } from "./signedLinks.js";
import { safeRequestUrl } from "@jskit-ai/kernel/server/runtime/requestUrl";
import { isStagingOrProduction } from "@jskit-ai/kernel/shared/support/appEnvironment";
import { SECOND_FACTOR_REQUIRED } from "../../shared/authSecondFactor.js";
import { isSecondFactorMet, secondFactorRequiredParams } from "../secondFactor.js";
import { hostOnlyCookieName } from "../utils.js";

import { assertAuthPolicyDeps, normalizeActorResolution } from "./authPolicySupport.js";
import { AUTH_POLICY_DENY_REASONS, createAuthPolicyError } from "./errors.js";
import { AUTH_POLICIES, CONTEXT_POLICIES, resolveAuthPolicyMeta } from "./routeMeta.js";

const DEFAULT_API_PREFIX = "/api/";
const DEFAULT_UNSAFE_METHODS = Object.freeze(["POST", "PUT", "PATCH", "DELETE"]);

function normalizeUnsafeMethods(methodsValue) {
  const source = Array.isArray(methodsValue) ? methodsValue : DEFAULT_UNSAFE_METHODS;
  return new Set(source.map((method) => String(method || "").trim().toUpperCase()).filter(Boolean));
}

function normalizeApiPrefix(value) {
  const normalized = String(value || "").trim();
  return normalized || DEFAULT_API_PREFIX;
}

function resolveRouteConfig(request) {
  if (!request.routeOptions || typeof request.routeOptions !== "object") {
    return {};
  }

  const routeConfig = request.routeOptions.config;
  if (!routeConfig || typeof routeConfig !== "object") {
    return {};
  }

  return routeConfig;
}

function enforceCsrfProtection(fastify, request, reply) {
  return new Promise((resolve, reject) => {
    fastify.csrfProtection(request, reply, (error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

function resolveCsrfToken(request) {
  return request.headers["csrf-token"] || request.headers["x-csrf-token"] || request.headers["x-xsrf-token"] || null;
}

function resolveOwnerValue(meta, request) {
  // readable-check: allow method-probe - data: a route's auth policy config may name an owner resolver
  if (typeof meta.ownerResolver === "function") {
    return meta.ownerResolver({
      req: request,
      res: request.raw,
      url: safeRequestUrl(request),
      params: request.params || {},
      user: request.user || null
    });
  }

  if (typeof meta.ownerParam === "string" && meta.ownerParam) {
    return request.params ? request.params[meta.ownerParam] : null;
  }

  return null;
}

// The headers an app's requests carry across origins, which CORS allows.
const APP_REQUEST_HEADERS = "authorization, content-type, x-jskit-client, x-jskit-platform, x-jskit-app-version, x-jskit-bundle-version";
const APP_REQUEST_METHODS = "GET, HEAD, POST, PUT, PATCH, DELETE";

/** Whether the request says it is a Capacitor app's: `x-jskit-client: app`. */
function isAppRequest(request) {
  return String(request.headers?.["x-jskit-client"] || "") === "app";
}

/**
 * CORS for an app's origins alone: its screens load from capacitor://localhost or https://localhost, a different origin
 * from the server's. Credentials are never allowed, so no cookie crosses; an app signs in with its token.
 * @param {import("fastify").FastifyRequest} request
 * @param {import("fastify").FastifyReply} reply
 * @param {Set<string>} appOrigins
 * @returns {boolean} True when the request was a preflight, answered here.
 */
function answerAppCors(request, reply, appOrigins) {
  const origin = String(request.headers.origin || "");
  if (!appOrigins.has(origin)) {
    return false;
  }
  reply.header("access-control-allow-origin", origin);
  reply.header("vary", "Origin");
  if (request.method !== "OPTIONS" || !request.headers["access-control-request-method"]) {
    return false;
  }
  reply.header("access-control-allow-methods", APP_REQUEST_METHODS);
  reply.header("access-control-allow-headers", APP_REQUEST_HEADERS);
  reply.header("access-control-max-age", "600");
  reply.code(204).send();
  return true;
}

/** The tokens an app's sign-in answers, added to its JSON body (local auth sets request.appSession). */
function withAppSession(request, reply, payload) {
  const isJson = String(reply.getHeader("content-type") || "").includes("application/json");
  if (request.authCredentials !== "app" || !request.appSession || typeof payload !== "string" || !isJson) {
    return payload;
  }
  return JSON.stringify({ ...JSON.parse(payload), appSession: request.appSession });
}

function authPolicyPlugin(deps = {}, options = {}) {
  const { resolveActor, resolveContext, hasPermission, onPolicyDenied } = assertAuthPolicyDeps(deps);
  const apiPrefix = normalizeApiPrefix(options.apiPrefix);
  const unsafeMethods = normalizeUnsafeMethods(options.unsafeMethods);
  const csrfCookieOpts =
    options.csrfCookieOpts && typeof options.csrfCookieOpts === "object" ? options.csrfCookieOpts : {};
  // createError(status, englishMessage, { code }) builds each refusal.
  const { resolveCsrfToken: resolveCsrfTokenFn = resolveCsrfToken, createError = createAuthPolicyError } = options;

  // CSRF uses tokens checked against a secret cookie, never SameSite alone. In
  // staging and production (APP_ENV) that cookie is host-only (__Host-), so a sibling host cannot plant
  // a secret it knows and forge tokens.
  const csrfCookieSecure = typeof csrfCookieOpts.secure === "boolean" ? csrfCookieOpts.secure : isStagingOrProduction({ APP_ENV: options.appEnv });
  const csrfCookieOptions = {
    path: "/",
    sameSite: "lax",
    httpOnly: true,
    ...csrfCookieOpts,
    secure: csrfCookieSecure
  };
  const csrfCookieHostOnly = csrfCookieSecure && csrfCookieOptions.path === "/" && !csrfCookieOptions.domain;
  const appOrigins = new Set(options.appOrigins || []);
  // Tickets are kept in the store a deployment of several servers shares, when given; else in this process.
  const tickets = createConnectionTickets({ store: options.connectionTicketStore || createMemoryTicketStore() });
  const links = options.linkSecret ? createSignedLinks({ secret: options.linkSecret }) : null;

  /**
   * A stream's request (EventSource, WebSocket) takes the credentials of the request that asked for its ticket; a
   * signed link's request is signed in through its session. Both only for GET, and before anything reads credentials.
   */
  async function applyConnectionCredentials(fastify, request) {
    const query = request.method === "GET" && request.query && typeof request.query === "object" ? request.query : {};
    if (query.jskit_ticket) {
      const purpose = String(request.headers?.upgrade || "").toLowerCase() === "websocket" ? "socket" : "events";
      const credentials = await tickets.take(String(query.jskit_ticket), purpose);
      // Spent here, so a route's own query validation never sees it.
      delete query.jskit_ticket;
      if (!credentials) {
        throw createError(401, "This connection's ticket is not valid. Ask for a new one.", { code: "auth.ticket.invalid" });
      }
      if (credentials.app) {
        request.headers.authorization = credentials.authorization;
        request.headers["x-jskit-client"] = "app";
      } else {
        request.headers.cookie = credentials.cookie;
        request.cookies = fastify.parseCookie(credentials.cookie);
      }
      return "";
    }
    if (query[LINK_PARAM]) {
      // What the link was signed for: the request's path and query, without the link's own parameter, which comes last.
      const target = String(request.raw.url || request.url || "/").replace(new RegExp(`[?&]${LINK_PARAM}=[^&]*$`, "u"), "");
      const linked = links ? links.verify(String(query[LINK_PARAM]), target) : null;
      delete query[LINK_PARAM];
      if (!linked) {
        throw createError(401, "This link has expired or is not valid.", { code: "auth.link.invalid" });
      }
      request.linkedSession = linked;
      return "link";
    }
    return "";
  }

  return async function registerAuthPolicyPlugin(fastify) {
    await fastify.register(fastifyCookie);
    await fastify.register(fastifyCsrfProtection, {
      getToken: resolveCsrfTokenFn,
      cookieKey: hostOnlyCookieName("_csrf", csrfCookieHostOnly),
      cookieOpts: csrfCookieOptions
    });

    fastify.decorateRequest("user", null);
    fastify.decorateRequest("workspace", null);
    fastify.decorateRequest("membership", null);
    fastify.decorateRequest("permissions", null);
    fastify.decorateRequest("secondFactorAt", "");
    fastify.decorateRequest("sessionSignIn", null);
    fastify.decorateRequest("credentialsChangedAt", null);
    // The credentials the route takes ("cookies" or "bearer"), which the auth service authenticates the request by.
    fastify.decorateRequest("authCredentials", "cookies");
    // On a bearer route, the service key the request acts through ({ userId, name }); `user` is who it acts as.
    fastify.decorateRequest("actingVia", null);
    // An app's sign-in: the tokens its answer's body carries ({ accessToken, refreshToken, expiresIn }).
    fastify.decorateRequest("appSession", null);
    // The signed-in session's id, which a signed link is bound to; "" when signed out.
    fastify.decorateRequest("authSessionId", "");
    // A signed link's session and user ({ sessionId, userId }), which signs its request in.
    fastify.decorateRequest("linkedSession", null);
    // A ticket's credentials, once (`{ app, authorization, cookie }`), or null, as a promise: for a connection Fastify's
    // hooks never see, such as the realtime socket's handshake.
    fastify.decorate("takeConnectionTicket", (ticket, purpose) => tickets.take(String(ticket || ""), purpose));
    // A ticket for one stream (purpose "events" or "socket") carrying this request's credentials, as a promise.
    fastify.decorateRequest("issueConnectionTicket", function issueConnectionTicket(purpose) {
      return tickets.issue(this, purpose);
    });
    // A link to one of the server's paths that opens it as this request's signed-in person for a few minutes.
    fastify.decorateRequest("signLink", function signLink(path, ttlSeconds) {
      if (!links) {
        throw createError(503, "Signed links need AUTH_LINK_SECRET.", { code: "auth.link.unconfigured" });
      }
      // The session's own user is the provider's (`providerUserId`), which the provider checks the link against: an
      // application profile (users-core's) gives the actor an id of its own.
      const userId = String(this.user?.providerUserId || "");
      if (!this.authSessionId || !userId) {
        throw createError(401, "Sign in to make a signed link.", { code: "auth.link.signedOut" });
      }
      return links.sign({ path, sessionId: this.authSessionId, userId, ttlSeconds });
    });

    fastify.addHook("onRequest", async (request, reply) => {
      if (String(request.raw.url || request.url || "/").startsWith(apiPrefix) && answerAppCors(request, reply, appOrigins)) {
        return reply;
      }
      return undefined;
    });
    fastify.addHook("onSend", async (request, reply, payload) => withAppSession(request, reply, payload));

    // Authorization is decided before validation answers: the policy runs before Fastify validates a route's query and
    // path and before the route reads its body, so a caller who may not use a route never learns what it accepts. It
    // reads the path's params as the request sent them, before validation.
    fastify.addHook("preValidation", async (request, reply) => {
      const pathname = request.raw.url || request.url || "/";
      if (!String(pathname).startsWith(apiPrefix)) {
        return;
      }

      const meta = resolveAuthPolicyMeta(resolveRouteConfig(request));
      const bearer = meta.credentials === "bearer";
      const linked = bearer ? "" : await applyConnectionCredentials(fastify, request);
      // An app's request on a route that takes cookies: it carries its token instead, from an app's origin only. It
      // sends no cookie, so a forged cross-site request has nothing to ride on, and it takes no CSRF token.
      const app = !bearer && isAppRequest(request);
      if (app && !appOrigins.has(String(request.headers?.origin || ""))) {
        throw createError(403, "This app's origin is not allowed.", { code: "auth.app.originRefused" });
      }
      request.authCredentials = linked || (app ? "app" : meta.credentials);
      if (meta.csrfProtection && !bearer && !app && unsafeMethods.has(String(request.method || "").toUpperCase())) {
        await enforceCsrfProtection(fastify, request, reply);
      }

      if (meta.authPolicy === AUTH_POLICIES.PUBLIC) {
        return;
      }

      const resolution = normalizeActorResolution(await resolveActor(request, reply, meta));
      // A request is signed in only by the credentials it carries: a cookie answer never signs in a bearer route's caller
      // or an app's request, a bearer answer (a service key's) never signs in a route that takes cookies, and an app's
      // answer only an app's request, whatever the provider does.
      const actorResolution = resolution.authenticated && resolution.credentials !== request.authCredentials
        ? { ...resolution, authenticated: false, actor: null, refusal: null }
        : resolution;
      if (meta.authPolicy === AUTH_POLICIES.OPTIONAL && (actorResolution.transientFailure || !actorResolution.authenticated)) {
        // An optional route answers whoever is not signed in, or not provably so, as a public route does.
        return;
      }
      if (actorResolution.transientFailure) {
        onPolicyDenied({
          reason: AUTH_POLICY_DENY_REASONS.AUTH_UPSTREAM_UNAVAILABLE,
          statusCode: 503,
          request,
          meta,
          actor: actorResolution.actor,
          context: null
        });
        throw createError(503, "Authentication service temporarily unavailable. Please retry.", {
          code: "auth.session.unavailable"
        });
      }

      if (!actorResolution.authenticated) {
        // A bearer route's caller is another application's server: it is told in words why it is refused.
        const refusal = bearer ? actorResolution.refusal : null;
        const statusCode = refusal?.status || 401;
        onPolicyDenied({
          reason: AUTH_POLICY_DENY_REASONS.UNAUTHENTICATED,
          statusCode,
          request,
          meta,
          actor: actorResolution.actor,
          context: null
        });
        if ((bearer || app) && statusCode === 401) {
          const presented = /^Bearer /iu.test(String(request.headers.authorization || ""));
          reply.header("www-authenticate", presented ? 'Bearer error="invalid_token"' : "Bearer");
        }
        throw createError(statusCode, refusal?.message || "Authentication required.", { code: refusal?.code || "auth.session.required" });
      }

      request.user = actorResolution.actor;
      request.secondFactorAt = actorResolution.secondFactorAt;
      request.sessionSignIn = actorResolution.sessionSignIn;
      request.credentialsChangedAt = actorResolution.credentialsChangedAt;
      request.authSessionId = actorResolution.sessionId;
      request.actingVia = bearer ? actorResolution.via : null;
      request.workspace = null;
      request.membership = null;
      request.permissions = [];

      if (meta.authPolicy === AUTH_POLICIES.OWN) {
        const ownerValue = await resolveOwnerValue(meta, request);
        const userValue = request.user ? request.user[meta.userField] : null;

        if (ownerValue == null || userValue == null) {
          onPolicyDenied({
            reason: AUTH_POLICY_DENY_REASONS.OWNER_UNRESOLVED,
            statusCode: 400,
            request,
            meta,
            actor: actorResolution.actor,
            context: null
          });
          throw createError(400, "Route owner could not be resolved.", { code: "auth.policy.ownerUnresolved" });
        }

        if (String(ownerValue) !== String(userValue)) {
          onPolicyDenied({
            reason: AUTH_POLICY_DENY_REASONS.FORBIDDEN_OWNER_MISMATCH,
            statusCode: 403,
            request,
            meta,
            actor: actorResolution.actor,
            context: null
          });
          throw createError(403, "Forbidden.", { code: "auth.policy.ownerMismatch" });
        }
      } else if (meta.authPolicy !== AUTH_POLICIES.REQUIRED && meta.authPolicy !== AUTH_POLICIES.OPTIONAL) {
        onPolicyDenied({
          reason: AUTH_POLICY_DENY_REASONS.INVALID_AUTH_POLICY,
          statusCode: 500,
          request,
          meta,
          actor: actorResolution.actor,
          context: null
        });
        throw createError(500, "Invalid route auth policy configuration.", { code: "auth.policy.invalidConfiguration" });
      }

      let context = null;
      if (meta.contextPolicy !== CONTEXT_POLICIES.NONE || meta.permission) {
        context = await resolveContext({
          request,
          actor: actorResolution.actor,
          meta
        });
        const normalizedContext = context && typeof context === "object" ? context : {};
        request.workspace = normalizedContext.workspace || null;
        request.membership = normalizedContext.membership || null;
        request.permissions = Array.isArray(normalizedContext.permissions) ? normalizedContext.permissions : [];
      }

      if (meta.permission) {
        const allowed = await Promise.resolve(
          hasPermission({
            permission: meta.permission,
            permissions: request.permissions,
            request,
            actor: actorResolution.actor,
            context,
            meta
          })
        );
        if (!allowed) {
          onPolicyDenied({
            reason: AUTH_POLICY_DENY_REASONS.FORBIDDEN_PERMISSION,
            statusCode: 403,
            request,
            meta,
            actor: actorResolution.actor,
            context
          });
          throw createError(403, "Forbidden.", { code: "auth.policy.permissionDenied" });
        }
      }

      if (meta.secondFactor && !isSecondFactorMet(actorResolution.secondFactorAt, meta.secondFactor, Date.now())) {
        onPolicyDenied({
          reason: AUTH_POLICY_DENY_REASONS.SECOND_FACTOR_REQUIRED,
          statusCode: 403,
          request,
          meta,
          actor: actorResolution.actor,
          context
        });
        throw createError(403, SECOND_FACTOR_REQUIRED.message, {
          code: SECOND_FACTOR_REQUIRED.code,
          params: secondFactorRequiredParams(meta.secondFactor)
        });
      }
    });
  };
}

export { authPolicyPlugin };
