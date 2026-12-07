import * as client from "openid-client";
import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import {
  AUTH_OIDC_BACKCHANNEL_LOGOUT_PATH,
  AUTH_OIDC_REDIRECT_PATH
} from "../../shared/index.js";
import { isLoopbackHostname } from "./config.js";

const DISCOVERY_TTL_MS = 60 * 60 * 1000;

function registrationMetadata(origin, appName) {
  return {
    client_name: appName,
    redirect_uris: [`${origin}${AUTH_OIDC_REDIRECT_PATH}`],
    post_logout_redirect_uris: [`${origin}/`],
    backchannel_logout_uri: `${origin}${AUTH_OIDC_BACKCHANNEL_LOGOUT_PATH}`,
    token_endpoint_auth_method: "client_secret_basic",
    grant_types: ["authorization_code"],
    response_types: ["code"]
  };
}

/**
 * @param {unknown} error
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} logger
 */
function unreachable(error, logger) {
  if (error instanceof AppError) return error;
  logger.warn({ err: error }, "OIDC issuer request failed.");
  return new AppError(503, "Your accounts hub can't be reached right now. Try again in a moment.", {
    code: "auth.oidc.issuer.unreachable"
  });
}

/**
 * The relying party's view of one issuer: discovery, per-origin clients
 * (self-registered with the registration token, or the static client), and
 * the openid-client configuration each sign-in uses.
 * @param {object} dependencies
 * @param {import("../types.js").OidcConfig} dependencies.config
 * @param {import("../types.js").OidcStore} dependencies.store
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 * @param {import("openid-client").CustomFetch} [dependencies.fetchImpl] The fetch every issuer request uses.
 * @param {() => number} [dependencies.now]
 */
function createIssuerClient({ config, store, logger, fetchImpl = globalThis.fetch, now = () => Date.now() }) {
  const issuerUrl = config.issuer ? new URL(config.issuer) : null;
  const insecure = Boolean(issuerUrl && issuerUrl.protocol === "http:" && isLoopbackHostname(issuerUrl.hostname));
  const requestOptions = {
    [client.customFetch]: fetchImpl,
    ...(insecure ? { execute: [client.allowInsecureRequests] } : {})
  };
  let discovered = null;

  function configure(configuration) {
    configuration[client.customFetch] = fetchImpl;
    if (insecure) client.allowInsecureRequests(configuration);
    return configuration;
  }

  async function serverMetadata() {
    if (discovered && discovered.expiresAt > now()) return discovered.metadata;
    try {
      const configuration = await client.discovery(issuerUrl, "jskit-discovery", undefined, undefined, requestOptions);
      discovered = { metadata: configuration.serverMetadata(), expiresAt: now() + DISCOVERY_TTL_MS };
      return discovered.metadata;
    } catch (error) {
      throw unreachable(error, logger);
    }
  }

  function configurationFor(metadata, clientRecord) {
    return configure(new client.Configuration(
      metadata,
      clientRecord.clientId,
      {},
      clientRecord.clientSecret ? client.ClientSecretBasic(clientRecord.clientSecret) : client.None()
    ));
  }

  async function register(origin, appName) {
    let registered;
    try {
      registered = await client.dynamicClientRegistration(issuerUrl, registrationMetadata(origin, appName), undefined, {
        ...requestOptions,
        initialAccessToken: config.registrationToken
      });
    } catch (error) {
      // An accounts hub refuses an address its owner blocked with 403.
      if (error?.status === 403) {
        throw new AppError(403, "Your accounts hub has blocked this app's address.", { code: "auth.oidc.issuer.blocked" });
      }
      if (error?.status === 401 || String(error?.error || "") === "invalid_token") {
        throw new AppError(503, "Your accounts hub refused this app's registration token. Check AUTH_OIDC_REGISTRATION_TOKEN.", {
          code: "auth.oidc.issuer.tokenRefused"
        });
      }
      throw unreachable(error, logger);
    }
    const metadata = registered.clientMetadata();
    const ours = {
      issuer: config.issuer,
      origin,
      clientId: metadata.client_id,
      clientSecret: metadata.client_secret || "",
      registrationAccessToken: metadata.registration_access_token || "",
      registrationClientUri: metadata.registration_client_uri || ""
    };
    const stored = await store.insertClient(ours);
    if (stored.clientId !== ours.clientId) await deleteRegistration(ours);
    return stored;
  }

  /**
   * Deletes a client this server registered after another server of the app stored its own for the same address
   * (RFC 7592), so the issuer is not left with a client nobody uses. A failure is logged: the stored client still
   * signs in.
   */
  async function deleteRegistration(clientRecord) {
    if (!clientRecord.registrationClientUri || !clientRecord.registrationAccessToken) return;
    try {
      const response = await fetchImpl(clientRecord.registrationClientUri, {
        method: "DELETE",
        headers: { authorization: `Bearer ${clientRecord.registrationAccessToken}` }
      });
      if (!response.ok) throw new Error(`The issuer answered ${response.status}.`);
    } catch (error) {
      logger.warn({ err: error, clientId: clientRecord.clientId }, "OIDC issuer did not delete a client registered twice.");
    }
  }

  /**
   * The client this app uses at `origin`, registered on first use. An address
   * still waiting for approval signs in to the hub's own waiting page. Two
   * servers meeting an address's first sign-in at once may each register; the
   * client stored first is the one both use, and the other is deleted.
   */
  async function clientFor(origin, { appName = "App" } = {}) {
    if (config.setupProblem) throw new AppError(503, config.setupProblem, { code: config.setupProblemCode });
    if (config.staticClient) return { clientId: config.staticClient.clientId, clientSecret: config.staticClient.clientSecret };
    return (await store.findClient(config.issuer, origin)) || register(origin, appName);
  }

  async function configurationForOrigin(origin, options) {
    const record = await clientFor(origin, options);
    return configurationFor(await serverMetadata(), record);
  }

  async function configurationForClientId(clientId) {
    if (!(await audiences()).includes(clientId)) return null;
    // Logout addresses need only the client id, never its secret.
    return configurationFor(await serverMetadata(), { clientId, clientSecret: "" });
  }

  async function audiences() {
    return config.staticClient ? [config.staticClient.clientId] : store.listClientIds(config.issuer);
  }

  return Object.freeze({
    audiences,
    clientFor,
    configurationForClientId,
    configurationForOrigin,
    serverMetadata
  });
}

export {
  createIssuerClient,
  registrationMetadata
};
