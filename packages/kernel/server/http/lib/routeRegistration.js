import { deepFreeze } from "../../../shared/support/deepFreeze.js";
import { isRecord, normalizeObject, normalizeText } from "../../../shared/support/normalize.js";
import { AppError } from "../../runtime/errors.js";
import { applyRoutePolicy } from "../../support/routePolicyConfig.js";
import { normalizeSurfaceId } from "../../../shared/surface/registry.js";
import { registerJsonApiContentTypeParser } from "../errorHandling.js";
import { RouteRegistrationError } from "./errors.js";
import { attachDirectRequestActionExecutor, authorizeRouteAction } from "../directRequestActionExecutor.js";
import { resolveRouteLabel } from "./routeSupport.js";
import { JSON_API_CONTENT_TYPE } from "./routeTransport.js";
import { rateLimitRouteConfig } from "./routeRateLimits.js";
import { schemaCacheKey } from "../responseSerializerFactory.js";
import { isDeepFrozen } from "./deepFrozen.js";

/** @typedef {import("../../types.js").ActionCatalogue} ActionCatalogue */
/** @typedef {import("../../types.js").RuntimeFastify} RuntimeFastify */

const { structuredClone: cloneRouteSchema } = globalThis;
const UNSAFE_BODY_METHODS = Object.freeze(["POST", "PUT", "PATCH"]);
const REQUEST_INPUT_KEYS = Object.freeze(["body", "query", "params"]);
const VALIDATION_SCHEMA_PARTS = Object.freeze(["body", "querystring", "params", "headers"]);
// Fastify's Ajv compiles each schema object it has not seen before, and every route's schema is a fresh copy, so
// routes sharing a schema (a record id, a list query) compiled it once each. One object per distinct JSON schema in
// the process makes it once per server instead.
// readable-check: allow no-process-state - per-process: one shared object per distinct route JSON schema, built from code
const validationSchemas = new Map();

function sharedValidationSchema(schema) {
  const key = schemaCacheKey(schema);
  if (key === undefined) {
    return schema;
  }
  if (!validationSchemas.has(key)) {
    validationSchemas.set(key, deepFreeze(schema));
  }
  return validationSchemas.get(key);
}

// Fastify's own serializer writes a `type` into a schema node that names keywords of one type but no type itself, and a
// frozen node refuses that write, so a schema with such a node is copied for each route like any other.
const TYPE_KEYWORDS = new Set([
  "properties", "required", "additionalProperties", "patternProperties", "maxProperties", "minProperties",
  "dependencies", "items", "additionalItems", "maxItems", "minItems", "uniqueItems", "contains", "maxLength",
  "minLength", "pattern", "multipleOf", "maximum", "exclusiveMaximum", "minimum", "exclusiveMinimum"
]);
const sharedResponseSchemas = new WeakMap();

function namesEveryType(value) {
  if (value === null || typeof value !== "object") return true;
  if (!Array.isArray(value) && value.type === undefined && Object.keys(value).some((key) => TYPE_KEYWORDS.has(key))) {
    return false;
  }
  return Object.values(value).every(namesEveryType);
}

// A response schema that is plain JSON, frozen all the way down and names every node's type (the standard error
// responses every route carries) can never change, so routes share it and its serializer is keyed once, not per route.
function isSharedResponseSchema(entry) {
  if (entry === null || typeof entry !== "object") return false;
  if (!sharedResponseSchemas.has(entry)) {
    sharedResponseSchemas.set(entry, isDeepFrozen(entry) && schemaCacheKey(entry) !== undefined && namesEveryType(entry));
  }
  return sharedResponseSchemas.get(entry);
}

// Each route gets its own copy of its schema, which Fastify changes, except for the response schemas routes share.
function copyRouteSchema(schema) {
  if (!isRecord(schema?.response)) {
    return cloneRouteSchema(schema);
  }
  const { response, ...parts } = schema;
  const copy = cloneRouteSchema(parts);
  copy.response = Object.fromEntries(Object.entries(response).map(([statusCode, entry]) => [
    statusCode,
    isSharedResponseSchema(entry) ? entry : cloneRouteSchema(entry)
  ]));
  return copy;
}

function toFastifyRouteOptions(route) {
  const schema = copyRouteSchema(route.schema);
  if (shouldStripFastifyBodySchema(route, schema)) {
    delete schema.body;
  }
  for (const part of VALIDATION_SCHEMA_PARTS) {
    if (isRecord(schema?.[part])) {
      schema[part] = sharedValidationSchema(schema[part]);
    }
  }
  return {
    method: route.method,
    url: route.path,
    ...(schema ? { schema } : {}),
    ...(route.bodyLimit ? { bodyLimit: route.bodyLimit } : {}),
    config: {
      ...normalizeObject(route.config),
      ...(route.transport ? { transport: route.transport } : {}),
      ...rateLimitRouteConfig(route.rateLimit)
    }
  };
}

function shouldStripFastifyBodySchema(route, schema) {
  if (!isRecord(schema) || !Object.hasOwn(schema, "body")) {
    return false;
  }

  // readable-check: allow method-probe - data: a route may transform its body input
  return typeof route.input?.body === "function";
}

function normalizeHeaderValue(value) {
  if (Array.isArray(value)) {
    return String(value[0] || "").trim();
  }
  return String(value || "").trim();
}

function normalizeMediaType(value = "") {
  return normalizeHeaderValue(value)
    .split(";")[0]
    .trim()
    .toLowerCase();
}

function routeDefinesRequestBody(route) {
  return route.schema?.body != null;
}

function shouldEnforceRequestContentType(route, transport) {
  return (
    UNSAFE_BODY_METHODS.includes(route.method) &&
    normalizeText(transport?.contentType).length > 0 &&
    routeDefinesRequestBody(route)
  );
}

function routeRequiresJsonApiContentTypeParser(route) {
  return routeDefinesRequestBody(route) && normalizeMediaType(route.transport?.contentType) === JSON_API_CONTENT_TYPE;
}

function enforceRequestContentType({ request, route, transport }) {
  if (!shouldEnforceRequestContentType(route, transport)) {
    return;
  }

  const expectedContentType = normalizeMediaType(transport.contentType);
  const actualContentType = normalizeMediaType(request.headers["content-type"]);
  if (actualContentType === expectedContentType) {
    return;
  }

  throw new AppError(415, `Content-Type must be ${transport.contentType}.`, {
    code: "unsupported_media_type",
    params: { contentType: transport.contentType }
  });
}

async function buildRequestInput(request, { inputTransforms, transportInputTransforms }) {
  const input = {};
  for (const key of REQUEST_INPUT_KEYS) {
    let value = request[key];
    const transportTransform = transportInputTransforms?.[key];
    if (typeof transportTransform === "function" && (key !== "body" || value !== undefined)) {
      value = await transportTransform(value, request);
    }
    const inputTransform = inputTransforms?.[key];
    if (typeof inputTransform === "function") {
      value = await inputTransform(value, request);
    }
    input[key] = value;
  }
  return Object.freeze(input);
}

async function executeMiddlewareStack(middleware, request, reply, sending) {
  for (const handler of middleware) {
    await handler(request, reply);
    if (sending.started || reply.sent) {
      return;
    }
  }
}

/**
 * Replaces the reply's send with the route's transport and output transforms. The returned record says whether a
 * send has started: Fastify may still be finishing it after send returns, for example running an asynchronous
 * onError hook for a response its serializer refused.
 */
function wrapReplySend({ reply, request, route, outputTransform, transport }) {
  const originalSend = reply.send.bind(reply);
  const sending = { started: false };
  reply.send = function transformedSend(payload) {
    const statusCode = Number(reply.statusCode || 200);

    if (payload instanceof Error || statusCode >= 400) {
      if (
        normalizeText(transport?.contentType) &&
        !reply.hasHeader("content-type")
      ) {
        reply.header("Content-Type", transport.contentType);
      }

      sending.started = true;
      return originalSend(payload);
    }

    let nextPayload = payload;
    // readable-check: allow method-probe - data: a route's transport may define a response serializer
    if (typeof transport?.response === "function") {
      const transportedPayload = transport.response(payload, {
        request,
        reply,
        route,
        transport,
        statusCode
      });

      // readable-check: allow method-probe - data: a serializer's result must not be a promise
      if (transportedPayload && typeof transportedPayload.then === "function") {
        throw new RouteRegistrationError(`Route ${resolveRouteLabel(route)} transport.response must return synchronously.`);
      }

      nextPayload = transportedPayload === undefined ? nextPayload : transportedPayload;
    }

    if (typeof outputTransform === "function") {
      const transformedPayload = outputTransform(nextPayload, {
        request,
        reply,
        route,
        transport,
        statusCode
      });

      // readable-check: allow method-probe - data: an output transform's result must not be a promise
      if (transformedPayload && typeof transformedPayload.then === "function") {
        throw new RouteRegistrationError(`Route ${resolveRouteLabel(route)} output transform must return synchronously.`);
      }

      nextPayload = transformedPayload === undefined ? nextPayload : transformedPayload;
    }

    if (
      normalizeText(transport?.contentType) &&
      statusCode !== 204 &&
      !reply.hasHeader("content-type")
    ) {
      reply.header("Content-Type", transport.contentType);
    }

    sending.started = true;
    return originalSend(nextPayload);
  };
  return sending;
}

// The route auth policies whose caller the auth policy signs in before validation: "optional" signs in a caller a
// valid session names and lets anyone else through, whom the action then judges as signed out.
const SIGNED_IN_BEFORE_VALIDATION = Object.freeze(["required", "own", "optional"]);

/**
 * Whether the route's action is authorized before the route validates or reads anything the request sends: a route
 * that names its action and whose caller the auth policy signs in before validation (`auth` "required", "own" or
 * "optional"). A public route's caller is identified, if at all, by the application's own hooks or route handler
 * wrapper, so its action is authorized where the handler runs it, as it always is.
 * @param {{ actionId: string, auth?: unknown }} route
 */
function authorizesActionFirst(route) {
  return Boolean(route.actionId) && SIGNED_IN_BEFORE_VALIDATION.includes(/** @type {string} */ (route.auth));
}

/**
 * @param {RuntimeFastify} fastify
 * @param {object} options
 * @param {ReadonlyArray<any>} options.routes The router's routes, each with its handler.
 * @param {ActionCatalogue} options.actions
 */
function registerRoutes(fastify, { routes, actions }) {
  const publicRoutes = routes.filter((route) => route.internal !== true);

  if (publicRoutes.some((route) => routeRequiresJsonApiContentTypeParser(route))) {
    registerJsonApiContentTypeParser(fastify);
  }

  for (const route of publicRoutes) {
    const routeOptions = applyRoutePolicy(toFastifyRouteOptions(route), route);
    const routeTransport = route.transport || null;
    const routeActionDefaultSurface = normalizeSurfaceId(route.surface || routeOptions.config.surface);

    fastify.route({
      ...routeOptions,
      // A signed-in or optional route that names its action (`actionId`) refuses a caller that action refuses before
      // anything the request sends is validated or read: Fastify validates the query and path after the preValidation
      // hooks, and the handler builds the body input. A route's own hooks run after the application's, so the auth
      // policy's preValidation hook has signed the caller in.
      ...(authorizesActionFirst(route) ? {
        preValidation: async (request) => {
          await authorizeRouteAction({ actions, request, actionId: route.actionId, defaultSurfaceId: routeActionDefaultSurface });
        }
      } : {}),
      handler: /** @param {any} request Decorated with input and executeAction(). */ async (request, reply) => {
        attachDirectRequestActionExecutor({
          actions,
          request,
          defaultSurfaceId: routeActionDefaultSurface
        });

        enforceRequestContentType({
          request,
          route,
          transport: routeTransport
        });

        const transportInputTransforms = routeTransport?.request || null;
        if (route.input || transportInputTransforms) {
          request.input = await buildRequestInput(request, {
            inputTransforms: route.input,
            transportInputTransforms
          });
        }

        const sending = wrapReplySend({
          reply,
          request,
          route,
          outputTransform: route.output,
          transport: routeTransport
        });

        await executeMiddlewareStack(route.middleware, request, reply, sending);
        if (!sending.started && !reply.sent) {
          const result = await route.handler(request, reply);
          // A handler answers by sending its reply or by returning its result, as an action route returns its
          // action's. The router sends a returned result unless the handler started a send itself, which only the
          // router can tell: a send can still be finishing after it returns.
          if (result !== undefined && !sending.started && !reply.sent) {
            reply.send(result);
          }
        }
        // A started send can still be finishing, its refused response waiting on an onError hook before the error
        // handler answers; returning the reply makes Fastify wait for it instead of sending the reply again itself,
        // which Fastify refuses inside onError (FST_ERR_SEND_INSIDE_ONERR) and which then crashed the process.
        return sending.started ? reply : undefined;
      }
    });
  }

  return {
    routeCount: publicRoutes.length
  };
}

export { registerRoutes };
