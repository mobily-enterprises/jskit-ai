// readable-check: allow no-direct-knex - infrastructure: the accounts hub, which hands the application's Knex to its own protocol stores
import { createAccountStore } from "./accounts.js";
import { createKnexAdapterClass, deleteExpiredModels } from "./adapter.js";
import { createClientStore } from "./clients.js";
import { createEmailTokenStore } from "./emailTokens.js";
import { createGoogleSignIn } from "./google.js";
import { createHubSessionStore, createSettingStore, hubSessionCookieName } from "./hubSessions.js";
import { ACTIVE_STATUSES, createOidcProvider } from "./oidcProvider.js";
import { createRateLimiter } from "./rateLimits.js";
import { createSigningKeyStore } from "./signingKeys.js";

// The most back-channel logout requests one account's sign-out sends at once.
const BACKCHANNEL_LOGOUTS_AT_ONCE = 8;

/**
 * The collaborators the hub's protocol routes and its own API share: its
 * stores, mailer, Google sign-in and signing keys, and the OpenID Connect
 * provider built over them. A changed signing key rebuilds the provider, so
 * callers read it through oidcProvider().
 * @param {object} dependencies
 * @param {import("@jskit-ai/database-runtime/server/types").RuntimeKnex} dependencies.knex
 * @param {import("./types.js").HubConfig} dependencies.config
 * @param {{ enabled: boolean, secret: string }} dependencies.devAuth Whether an editor's preview may sign in as an existing account, and the secret it sends.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 * @param {import("./types.js").HubMailer} dependencies.mailer
 * @param {import("./types.js").HubClock} dependencies.now
 * @param {import("./types.js").GoogleEndpoints} dependencies.googleEndpoints
 * @param {typeof fetch} dependencies.fetchImpl
 * @param {import("./types.js").HubTexts} dependencies.texts The hub's pages and emails in a person's language.
 * @param {boolean} [dependencies.sharedAddress] Every client shares one address (a browser test server), so the hub
 *   counts no address's sign-ins or emails, only each email address's.
 */
async function createHub({ knex, config, devAuth, logger, mailer, now, googleEndpoints, fetchImpl, texts, sharedAddress = false }) {
  const Adapter = createKnexAdapterClass({ knex, now });
  const accounts = createAccountStore({ knex, now });
  const clients = createClientStore({ knex, now });
  const keys = createSigningKeyStore({ knex, secret: config.secret, now });
  const sessions = createHubSessionStore({ knex, now });
  const settings = createSettingStore({ knex });
  const emailTokens = createEmailTokenStore({ knex, now });
  const rateLimiter = createRateLimiter({ knex, now, sharedAddress });
  const google = config.google
    ? createGoogleSignIn({ google: config.google, issuer: config.issuer, Adapter, endpoints: googleEndpoints, fetchImpl })
    : null;

  /** The provider over the active signing keys, the keys' fingerprint, and its request handler. */
  async function buildProvider() {
    await keys.ensureActiveKey();
    const keyFingerprint = await keys.fingerprint();
    const provider = createOidcProvider({
      config,
      jwks: await keys.jwks(),
      Adapter,
      accounts,
      clients,
      texts,
      async hasHubSession(ctx, accountId) {
        const session = await sessions.find(ctx.cookies.get(hubSessionCookieName(config), { signed: false }));
        return session?.accountId === accountId;
      }
    });
    return { provider, keyFingerprint, callback: provider.callback() };
  }

  let current = await buildProvider();
  let rebuilding = null;

  /**
   * The provider over the signing keys in the database now. Another server's rotation changes them, so every
   * protocol request reads their fingerprint, one small query, and the first request after a change rebuilds the
   * provider: the JWKS this server answers has a key the moment any server can sign with it.
   */
  async function freshProvider() {
    const fingerprint = await keys.fingerprint();
    // A rebuild already under way may have read the keys before this change: one more then reads them after it.
    for (let attempt = 0; attempt < 2 && current.keyFingerprint !== fingerprint; attempt += 1) await rebuild();
    return current;
  }

  function rebuild() {
    rebuilding ||= buildProvider()
      .then((built) => {
        current = built;
      })
      .finally(() => {
        rebuilding = null;
      });
    return rebuilding;
  }

  /** The OpenID Connect provider over the current signing keys. */
  function oidcProvider() {
    return current.provider;
  }

  /** Answers an OpenID Connect protocol request with the provider over the signing keys in the database now. */
  async function handleProtocolRequest(rawRequest, rawReply) {
    let built;
    try {
      built = await freshProvider();
    } catch (error) {
      logger.error({ err: error }, "The accounts hub could not read its signing keys.");
      rawReply.statusCode = 503;
      rawReply.setHeader("content-type", "application/json");
      rawReply.end(JSON.stringify({ error: "temporarily_unavailable", error_description: "The accounts hub cannot sign right now." }));
      return;
    }
    built.callback(rawRequest, rawReply);
  }

  async function refreshKeysIfChanged() {
    await keys.retireExpired();
    await freshProvider();
  }

  async function rotateSigningKey() {
    const kid = await keys.rotate();
    await freshProvider();
    return kid;
  }

  // Back-channel logouts still being sent, after the request that asked for them has answered.
  const backgroundWork = new Set();

  /** Runs `work` after the current request, which does not wait for it; whenIdle() does. */
  function runInBackground(work) {
    const running = work()
      .catch((error) => logger.error({ err: error }, "Accounts hub background work failed."))
      .finally(() => backgroundWork.delete(running));
    backgroundWork.add(running);
  }

  /** Resolves once the background work started so far has finished. */
  async function whenIdle() {
    await Promise.all(backgroundWork);
  }

  /** Sends a signed logout token to one app when it asked for back-channel logout; a refusal is logged. */
  async function backchannelLogoutOne(provider, clientId, accountId) {
    const client = await provider.Client.find(clientId);
    if (!client?.backchannelLogoutUri) return;
    try {
      await client.backchannelLogout(accountId);
    } catch (error) {
      logger.warn({ clientId, err: error }, "Back-channel logout was not accepted.");
    }
  }

  /**
   * Sends a signed logout token to each approved app among `clientIds` that asked for back-channel logout, up to
   * BACKCHANNEL_LOGOUTS_AT_ONCE at a time: one slow app does not hold the others back.
   */
  async function backchannelLogout(accountId, clientIds) {
    const provider = current.provider;
    const waiting = await clients.listIdsWithStatus(ACTIVE_STATUSES, clientIds);
    async function sendNext() {
      while (waiting.length) await backchannelLogoutOne(provider, waiting.shift(), accountId);
    }
    await Promise.all(Array.from({ length: Math.min(BACKCHANNEL_LOGOUTS_AT_ONCE, waiting.length) }, sendNext));
  }

  /**
   * Ends the account's hub and app sessions everywhere. The apps it signed in to, read from its grants before they are
   * deleted, are told through back-channel logout as background work: the request answers without waiting for them.
   */
  async function endEverySession(accountId) {
    const clientIds = await sessions.grantedClientIds(accountId);
    await sessions.destroyAllForAccount(accountId);
    if (clientIds.length) runInBackground(() => backchannelLogout(accountId, clientIds));
  }

  async function maintain() {
    try {
      await refreshKeysIfChanged();
      await clients.removeIdleDevelopmentClients();
      await deleteExpiredModels({ knex, now });
      await emailTokens.deleteExpired();
      await rateLimiter.deleteExpired();
    } catch (error) {
      logger.error({ err: error }, "Accounts hub maintenance failed.");
    }
  }

  return Object.freeze({
    config,
    devAuth,
    logger,
    now,
    Adapter,
    accounts,
    clients,
    keys,
    sessions,
    settings,
    emailTokens,
    rateLimiter,
    mailer,
    texts,
    google,
    oidcProvider,
    handleProtocolRequest,
    rotateSigningKey,
    endEverySession,
    whenIdle,
    maintain
  });
}

export { createHub };
