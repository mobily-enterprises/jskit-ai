import {
  normalizeRouteVisibility,
  normalizeRouteVisibilityToken,
  normalizeVisibilityContext
} from "../../shared/support/visibility.js";
import { normalizeText, isRecord } from "../../shared/support/normalize.js";
import { browserTestServer } from "../../shared/support/appEnvironment.js";
import { resolveRequest } from "../actions/actionContributorHelpers.js";
import { normalizeActionChannel } from "../actions/executionContext.js";
import { createRouter } from "./lib/router.js";
import { registerRoutes } from "./lib/routeRegistration.js";
import { registerRouteRateLimiter } from "./lib/routeRateLimits.js";
import {
  registerApiErrorHandler,
  registerBodylessContentTypeNormalizer
} from "./errorHandling.js";

/** @typedef {import("../types.js").ActionCatalogue} ActionCatalogue */
/** @typedef {import("../types.js").RuntimeFastify} RuntimeFastify */

function normalizeResolver({ id, resolve } = {}) {
  const resolverId = normalizeText(id);
  if (!resolverId) {
    throw new TypeError("HTTP visibility resolver id is required.");
  }
  // readable-check: allow method-probe - input validation: a registered visibility resolver must have resolve()
  if (typeof resolve !== "function") {
    throw new TypeError(`HTTP visibility resolver "${resolverId}" requires resolve().`);
  }
  return Object.freeze({
    id: resolverId,
    resolve
  });
}

/**
 * The runtime.http capability: the routes features register, served by the
 * application's Fastify instance once the runtime starts.
 * @param {object} dependencies
 * @param {RuntimeFastify} dependencies.fastify
 * @param {ActionCatalogue} dependencies.actions
 * @param {import("../types.js").RuntimeHttpRateLimits} dependencies.rateLimits Where routes' `rateLimit` counts.
 * @param {import("../types.js").RuntimeEnv} [dependencies.env] On a browser test server (`browserTestServer`), every
 *   client shares one address, so routes' `rateLimit` counts none.
 */
function createCapabilityHttpRuntime({ fastify, actions, rateLimits, env = {} }) {
  const router = createRouter();
  const visibilityResolvers = [];
  const visibilityResolverIds = new Set();
  let started = false;
  let registration = null;

  function assertOpen() {
    if (started) {
      throw new Error("HTTP runtime registration is closed after startup.");
    }
  }

  function registerVisibilityResolver(value) {
    assertOpen();
    const resolver = normalizeResolver(value);
    if (visibilityResolverIds.has(resolver.id)) {
      throw new Error(`HTTP visibility resolver "${resolver.id}" is duplicated.`);
    }
    visibilityResolverIds.add(resolver.id);
    visibilityResolvers.push(resolver);
    return api;
  }

  actions.registerContextContributor({
    id: "runtime.http.visibility",
    async contribute({ actionId, version, definition, input, context }) {
      const visibility = normalizeRouteVisibilityToken(context.routeVisibility);
      const patch = {};
      for (const resolver of visibilityResolvers) {
        const contribution = await resolver.resolve(Object.freeze({
          request: resolveRequest(context),
          visibility,
          context,
          input,
          actionId,
          version,
          definition,
          channel: normalizeActionChannel(context.channel)
        }));
        if (isRecord(contribution)) {
          Object.assign(patch, contribution);
        }
      }
      const coreVisibility = normalizeRouteVisibility(visibility);
      const visibilityContext = normalizeVisibilityContext({
        ...patch,
        visibility,
        requiresActorScope: patch.requiresActorScope === true || coreVisibility === "user"
      });
      return {
        visibilityContext,
        requestMeta: {
          visibilityContext,
          routeVisibility: visibilityContext.visibility
        }
      };
    }
  });

  async function start() {
    assertOpen();
    started = true;
    registerBodylessContentTypeNormalizer(fastify);
    registerApiErrorHandler(fastify);
    const routes = router.list().filter((route) => route.internal !== true);
    await registerRouteRateLimiter(fastify, routes, { rateLimits, sharedAddress: browserTestServer(env) });
    registration = Object.freeze(registerRoutes(fastify, {
      actions,
      routes
    }));
    return registration;
  }

  function diagnostics() {
    return Object.freeze({
      started,
      routeCount: registration?.routeCount || router.list().filter((route) => route.internal !== true).length,
      visibilityResolverIds: Object.freeze([...visibilityResolverIds].sort())
    });
  }

  const api = Object.freeze({
    router,
    registerVisibilityResolver,
    start,
    diagnostics
  });
  return api;
}

export { createCapabilityHttpRuntime };
