// readable-check: allow no-direct-knex - infrastructure: the OpenID provider's entry, which hands the application's Knex to the hub
import { browserTestServer } from "@jskit-ai/kernel/shared/support/appEnvironment";
import { RegistrationError, validateRegistrationMetadata } from "./clients.js";
import { systemClock } from "./clock.js";
import { resolveHubConfig, resolveHubDevAuth } from "./config.js";
import { constantEquals, randomToken } from "./crypto.js";
import { GOOGLE_ENDPOINTS } from "./google.js";
import { createHub } from "./hub.js";
import { createHubTexts } from "./hubTexts.js";
import { registerHubRoutes } from "./hubRoutes.js";
import { createMailer } from "./mailer.js";

const MAINTENANCE_INTERVAL_MS = 60 * 1000;
const BODY_LIMIT = 56 * 1024;
/** Paths the hub serves outside the application's /api prefix. */
const HUB_GLOBAL_PATHS = Object.freeze(["/.well-known", "/oidc", "/hub"]);

function isHubPath(url) {
  const pathname = String(url || "").split("?")[0];
  return HUB_GLOBAL_PATHS.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

/**
 * Whether oidc-provider would read this path as its registration endpoint (`/oidc/reg` or `/oidc/reg/:clientId`): its
 * router folds letter case and drops one trailing slash, where Fastify matches the hub's registration routes exactly.
 */
function isRegistrationPath(url) {
  const pathname = String(url || "").split("?")[0].toLowerCase().replace(/\/+$/u, "");
  return pathname === "/oidc/reg" || pathname.startsWith("/oidc/reg/");
}

function bearerToken(request) {
  const match = /^Bearer\s+(.+)$/iu.exec(String(request.headers.authorization || ""));
  return match ? match[1].trim() : "";
}

function sendRegistrationError(reply, error) {
  return reply.code(error.status).type("application/json").send({
    error: error.error,
    error_description: error.message
  });
}

function parseJsonBody(buffer) {
  try {
    return JSON.parse(Buffer.isBuffer(buffer) ? buffer.toString("utf8") : String(buffer || ""));
  } catch {
    return null;
  }
}

/**
 * Creates the accounts hub: an OpenID Connect issuer, its registration
 * policy, the hub's own sign-in and admin API, and Google sign-in.
 * `mount(app)` registers everything on a Fastify instance.
 * @param {object} dependencies
 * @param {import("@jskit-ai/database-runtime/server/types").RuntimeKnex} dependencies.knex
 * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} dependencies.env
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 * @param {import("./types.js").HubMailer} [dependencies.mailer] Sends the hub's emails instead of the configured sender.
 * @param {import("./types.js").HubClock} [dependencies.now]
 * @param {string} [dependencies.appRoot] The app's root; its src/locales/<code>/jskit.json files translate the hub's pages and emails.
 * @param {ReadonlyArray<object>} [dependencies.catalogs] Extra English catalogs that reword the hub's pages and emails.
 * @param {import("./types.js").GoogleEndpoints} [dependencies.googleEndpoints]
 * @param {typeof fetch} [dependencies.fetchImpl]
 */
async function createOidcIssuer({
  knex,
  env,
  logger,
  mailer,
  now = systemClock,
  appRoot = "",
  catalogs,
  googleEndpoints = GOOGLE_ENDPOINTS,
  fetchImpl = globalThis.fetch
}) {
  const config = resolveHubConfig(env, { appRoot });
  const hub = await createHub({
    knex,
    config,
    devAuth: resolveHubDevAuth(env),
    logger,
    mailer: mailer || createMailer({ mail: config.mail, env, logger, fetchImpl }),
    now,
    googleEndpoints,
    fetchImpl,
    texts: createHubTexts({ appRoot, catalogs }),
    sharedAddress: browserTestServer(env)
  });
  const { clients } = hub;
  let timer = null;
  // Client row writes that follow a sent response; close() waits for them, so they finish before the database closes.
  const followUps = new Set();

  /** Keeps the hub's own client rows in step once oidc-provider has answered with `status`. */
  function onProviderStatus(reply, matches, action) {
    reply.raw.once("finish", () => {
      if (!matches(reply.raw.statusCode)) return;
      const write = action()
        .catch((error) => logger.warn({ err: error }, "The hub could not keep its client row in step with a registration change."))
        .finally(() => followUps.delete(write));
      followUps.add(write);
    });
  }

  function forwardToProvider(request, reply) {
    const issuer = new URL(config.issuer);
    const headers = request.raw.headers;
    headers.host = issuer.host;
    headers["x-forwarded-host"] = issuer.host;
    headers["x-forwarded-proto"] = issuer.protocol.slice(0, -1);
    if (request.body !== undefined) request.raw.body = request.body;
    reply.hijack();
    hub.handleProtocolRequest(request.raw, reply.raw);
  }

  /**
   * Answers every other protocol request. A registration write reaches oidc-provider only through the hub's
   * registration routes, which check it against the hub's policy: one spelled another way (another letter case, a
   * trailing slash) that missed them is refused here rather than handed to oidc-provider unchecked.
   */
  function forwardProtocolRequest(request, reply) {
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method) && isRegistrationPath(request.url)) {
      return reply.code(404).type("application/json").send({
        error: "invalid_request",
        error_description: "Registration requests use the exact /oidc/reg address."
      });
    }
    return forwardToProvider(request, reply);
  }

  async function register(request, reply) {
    if (!constantEquals(bearerToken(request), config.registrationToken)) {
      return reply.code(401).type("application/json").send({
        error: "invalid_token",
        error_description: "A valid registration token is required."
      });
    }
    try {
      const { origin, name } = validateRegistrationMetadata(parseJsonBody(request.body));
      const status = await clients.statusForOrigin(origin, config.devOriginPatterns);
      const clientId = `app_${randomToken(16)}`;
      request.raw.hubClientId = clientId;
      await clients.insert({ clientId, origin, name, status });
      onProviderStatus(reply, (status) => status !== 201, () => clients.remove(clientId));
      reply.raw.setHeader("x-hub-client-status", status);
      return forwardToProvider(request, reply);
    } catch (error) {
      if (error instanceof RegistrationError) return sendRegistrationError(reply, error);
      throw error;
    }
  }

  async function updateRegistration(request, reply) {
    const row = await clients.get(request.params.clientId);
    if (row) {
      try {
        // RFC 7592 updates repeat the client's own id and secret.
        const { client_id: _clientId, client_secret: _clientSecret, ...metadata } = parseJsonBody(request.body) || {};
        const { origin, name } = validateRegistrationMetadata(metadata);
        if (origin !== row.origin) {
          throw new RegistrationError("invalid_client_metadata", "A registered app cannot move to another address. Register again instead.");
        }
        onProviderStatus(reply, (status) => status === 200, () => clients.rename(row.client_id, name));
      } catch (error) {
        if (error instanceof RegistrationError) return sendRegistrationError(reply, error);
        throw error;
      }
    }
    return forwardToProvider(request, reply);
  }

  async function deleteRegistration(request, reply) {
    const clientId = request.params.clientId;
    onProviderStatus(reply, (status) => status === 204, () => clients.remove(clientId));
    return forwardToProvider(request, reply);
  }

  // oidc-provider reads request bodies itself; only registration bodies are
  // read first, because the hub checks them against its policy.
  function protocolRoutes(instance, _options, done) {
    instance.removeAllContentTypeParsers();
    instance.addContentTypeParser("*", (_request, _payload, next) => next(null));
    const methods = ["GET", "HEAD", "POST", "PUT", "DELETE", "OPTIONS"];
    instance.route({ method: methods, url: "/.well-known/openid-configuration", handler: forwardToProvider });
    instance.route({ method: methods, url: "/oidc/*", handler: forwardProtocolRequest });
    instance.register((registration, _registrationOptions, registered) => {
      registration.removeAllContentTypeParsers();
      registration.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: BODY_LIMIT }, (_request, body, next) => next(null, body));
      registration.post("/oidc/reg", register);
      registration.put("/oidc/reg/:clientId", updateRegistration);
      registration.delete("/oidc/reg/:clientId", deleteRegistration);
      registered();
    });
    done();
  }

  async function mount(app) {
    // Hub pages are never framed. Development keeps the app's own pages
    // frameable so an editor's preview pane can show them.
    app.addHook("onRequest", async (request, reply) => {
      if (config.isStagingOrProduction || isHubPath(request.url)) {
        reply.raw.setHeader("x-frame-options", "DENY");
        reply.raw.setHeader("content-security-policy", "frame-ancestors 'none'");
      }
    });
    await app.register(protocolRoutes);
    await app.register((instance, _options, done) => {
      registerHubRoutes(instance, hub);
      done();
    });
    timer = setInterval(hub.maintain, MAINTENANCE_INTERVAL_MS);
    timer.unref();
  }

  async function close() {
    if (timer) clearInterval(timer);
    timer = null;
    await Promise.all(followUps);
    await hub.whenIdle();
  }

  return Object.freeze({
    config,
    hub,
    mount,
    maintain: hub.maintain,
    rotateSigningKey: hub.rotateSigningKey,
    close
  });
}

export { HUB_GLOBAL_PATHS, createOidcIssuer };
