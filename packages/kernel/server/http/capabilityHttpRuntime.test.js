import assert from "node:assert/strict";
import test from "node:test";
import { createSchema } from "json-rest-schema";

import { ActionProvider } from "../actions/actionProvider.js";
import { EventProvider } from "../runtime/EventProvider.js";
import { silentLogger } from "../runtime/logger.js";
import { createCapabilityRuntime } from "../../shared/capabilities/runtime.js";
import { defineFeature } from "../features/defineFeature.js";
import { HttpProvider } from "./HttpProvider.js";
import { createCapabilityHttpRuntime } from "./capabilityHttpRuntime.js";
import { createActionCatalogue } from "../actions/actionCatalogue.js";

function createFastifyStub() {
  return {
    routes: [],
    hooks: {},
    contentTypeParsers: new Map(),
    log: { error() {} },
    route(value) {
      this.routes.push(value);
    },
    addHook(name, handler) {
      this.hooks[name] = handler;
    },
    setErrorHandler(handler) {
      this.errorHandler = handler;
    },
    hasContentTypeParser(type) {
      return this.contentTypeParsers.has(type);
    },
    getDefaultJsonParser() {
      return (_request, body, done) => done(null, body);
    },
    addContentTypeParser(type, options, parser) {
      this.contentTypeParsers.set(type, { options, parser });
    }
  };
}

function createReply() {
  return {
    statusCode: 200,
    headers: {},
    code(value) {
      this.statusCode = value;
      return this;
    },
    header(name, value) {
      this.headers[name.toLowerCase()] = value;
      return this;
    },
    hasHeader(name) {
      return Object.hasOwn(this.headers, name.toLowerCase());
    },
    send(value) {
      this.payload = value;
      return this;
    }
  };
}

test("HttpProvider registers routes that invoke actions directly", async () => {
  const fastify = createFastifyStub();
  const feature = defineFeature({
    id: "feature.http-proof",
    domain: "http-proof",
    requires: { http: "runtime.http" },
    setup({ http }) {
      http.router.get("/proof", {
        surface: "app",
        visibility: "public"
      }, async (request, reply) => {
        const result = await request.executeAction({ actionId: "http-proof.read" });
        reply.code(200).send(result);
      });
      return {};
    },
    actions: [{
      id: "http-proof.read",
      kind: "query",
      channels: ["api"],
      surfaces: ["app"],
      input: { schema: createSchema({}) },
      async execute(_input, context) {
        return {
          channel: context.channel,
          surface: context.surface,
          visibility: context.visibilityContext.visibility,
          hasRequest: Boolean(context.requestMeta.request)
        };
      }
    }]
  });
  const runtime = createCapabilityRuntime({
    inputs: { "runtime.logger": silentLogger, "runtime.fastify": fastify },
    providers: [EventProvider, ActionProvider, HttpProvider, feature]
  });

  await runtime.start();
  assert.equal(fastify.routes.length, 1);
  assert.equal(fastify.routes[0].url, "/proof");

  const request = { id: "req-1", routeOptions: { config: fastify.routes[0].config } };
  const reply = createReply();
  await fastify.routes[0].handler(request, reply);

  assert.equal(reply.statusCode, 200);
  assert.deepEqual(reply.payload, {
    channel: "api",
    surface: "app",
    visibility: "public",
    hasRequest: true
  });
  assert.equal(Object.hasOwn(request, "scope"), false);
  await runtime.shutdown();
});

test("direct HTTP action execution preserves request-scoped stream dependencies", async () => {
  const fastify = createFastifyStub();
  const streamWriter = Object.freeze({ id: "writer-1" });
  const abortSignal = Object.freeze({ aborted: false });
  const feature = defineFeature({
    id: "feature.stream-proof",
    domain: "stream-proof",
    requires: { http: "runtime.http" },
    setup({ http }) {
      http.router.post("/stream-proof", { surface: "app", visibility: "public" }, async (request, reply) => {
        const result = await request.executeAction({
          actionId: "stream-proof.run",
          deps: { streamWriter, abortSignal }
        });
        reply.code(200).send(result);
      });
      return {};
    },
    actions: [{
      id: "stream-proof.run",
      kind: "stream",
      channels: ["api"],
      surfaces: ["app"],
      input: { schema: createSchema({}) },
      async execute(_input, _context, deps) {
        return {
          writerId: deps.streamWriter.id,
          aborted: deps.abortSignal.aborted
        };
      }
    }]
  });
  const runtime = createCapabilityRuntime({
    inputs: { "runtime.logger": silentLogger, "runtime.fastify": fastify },
    providers: [EventProvider, ActionProvider, HttpProvider, feature]
  });

  await runtime.start();
  const request = { routeOptions: { config: fastify.routes[0].config } };
  const reply = createReply();
  await fastify.routes[0].handler(request, reply);

  assert.deepEqual(reply.payload, { writerId: "writer-1", aborted: false });
  await runtime.shutdown();
});

test("route transport reaches the error handler before the route handler runs, even without a kind", async () => {
  const fastify = createFastifyStub();
  const transport = {
    contentType: "application/vnd.api+json",
    request: {
      query: (query) => ({ ...query, steps: [...(query.steps || []), "transport"] })
    },
    error(error, { statusCode, code }) {
      return { errors: [{ status: String(statusCode), code, title: error.message }] };
    }
  };
  const feature = defineFeature({
    id: "feature.transport-proof",
    domain: "transport-proof",
    requires: { http: "runtime.http" },
    setup({ http }) {
      http.router.get("/transport-proof/", {
        surface: "app",
        visibility: "public",
        transport
      }, async (request, reply) => {
        reply.code(200).send({ query: request.input.query });
      });
      return {};
    },
    actions: []
  });
  const runtime = createCapabilityRuntime({
    inputs: { "runtime.logger": silentLogger, "runtime.fastify": fastify },
    providers: [EventProvider, ActionProvider, HttpProvider, feature]
  });

  await runtime.start();
  const [route] = fastify.routes;
  assert.equal(route.url, "/transport-proof");
  assert.equal(typeof route.config.transport.error, "function");

  const errorReply = createReply();
  fastify.errorHandler(
    { message: "querystring/limit must be integer", validation: [{ instancePath: "/limit", message: "must be integer" }] },
    { routeOptions: { config: route.config } },
    errorReply
  );
  assert.equal(errorReply.statusCode, 400);
  assert.equal(errorReply.headers["content-type"], "application/vnd.api+json");
  assert.deepEqual(errorReply.payload, {
    errors: [{ status: "400", code: "validation_failed", title: "querystring/limit must be integer" }]
  });

  const reply = createReply();
  await route.handler({ query: { steps: ["client"] }, routeOptions: { config: route.config } }, reply);
  assert.deepEqual(reply.payload, { query: { steps: ["client", "transport"] } });
  assert.equal(reply.headers["content-type"], "application/vnd.api+json");
  await runtime.shutdown();
});

test("the HTTP runtime refuses a malformed or repeated visibility resolver, and any registration after it starts", async () => {
  const http = createCapabilityHttpRuntime({ fastify: createFastifyStub(), actions: createActionCatalogue(), rateLimits: {} });
  const resolve = () => ({});

  assert.throws(() => http.registerVisibilityResolver({ id: " ", resolve }), {
    name: "TypeError",
    message: "HTTP visibility resolver id is required."
  });
  assert.throws(() => http.registerVisibilityResolver({ id: "workspace", resolve: "workspace" }), {
    name: "TypeError",
    message: 'HTTP visibility resolver "workspace" requires resolve().'
  });
  assert.equal(http.registerVisibilityResolver({ id: "workspace", resolve }), http);
  http.registerVisibilityResolver({ id: "account", resolve });
  assert.throws(() => http.registerVisibilityResolver({ id: "workspace", resolve }), {
    message: 'HTTP visibility resolver "workspace" is duplicated.'
  });
  http.router.get("/one", { surface: "app", visibility: "public" }, async () => ({}));
  http.router.get("/two", { surface: "app", visibility: "public" }, async () => ({}));
  http.router.get("/hidden", { surface: "app", visibility: "public", internal: true }, async () => ({}));

  assert.deepEqual(http.diagnostics(), { started: false, routeCount: 2, visibilityResolverIds: ["account", "workspace"] });

  await http.start();
  assert.deepEqual(http.diagnostics(), { started: true, routeCount: 2, visibilityResolverIds: ["account", "workspace"] });
  assert.throws(() => http.registerVisibilityResolver({ id: "late", resolve }), {
    message: "HTTP runtime registration is closed after startup."
  });
  await assert.rejects(() => http.start(), { message: "HTTP runtime registration is closed after startup." });
});
