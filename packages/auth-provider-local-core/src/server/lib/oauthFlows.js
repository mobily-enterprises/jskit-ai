import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { invitationAsGiven } from "@jskit-ai/auth-core/server/authExtensions";
import { hostOnlyCookieName, normalizeReturnToPath } from "@jskit-ai/auth-core/server/utils";
import { AUTH_TEXTS, createAuthError } from "@jskit-ai/auth-core/server/authTexts";
import { NO_PASSWORD, accountDisabledError, hasPassword, normalizeDisplayName, registrationClosedError } from "./accounts.js";
import { buildAuthPayload } from "./authPayloads.js";
import { appleKeySet, readAppleNotification } from "./appleSignIn.js";
import { PUBLISHED_IDENTITY_KEYS, createNativeIdentityVerifier } from "./nativeSignIn.js";
import { createOAuthClients } from "./oauth.js";
import { cookieOptions, safeRequestCookies } from "./sessions.js";
import { createId, isExpiredIso, isoFromNow, randomToken, sha256Base64url } from "./tokens.js";

const OAUTH_ATTEMPT_COOKIE_NAME = "jskit_local_oauth_attempt";
const OAUTH_ATTEMPT_TTL_SECONDS = 10 * 60;
/** Every provider returns to the login page, which completes a sign-in or a link. */
const OAUTH_REDIRECT_PATH = "/auth/login";
/** Apple answers by form_post, to this route, which sends the browser on to the login page. */
const APPLE_REDIRECT_PATH = "/api/oauth/apple/callback";
const NATIVE_NONCE_TTL_SECONDS = 10 * 60;

/**
 * Signing in with a configured OAuth provider, and linking or unlinking one.
 * @param {object} dependencies
 * @param {import("../types.js").AuthLocalBackend} dependencies.backend
 * @param {import("../types.js").AuthLocalConfig} dependencies.config
 * @param {import("../types.js").AuthLocalFirstAccountSetup} dependencies.firstAccountSetup
 * @param {import("@jskit-ai/auth-core/server/types").AuthInvitationContextResolver} dependencies.invitationContextResolver
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 * @param {Map<string, import("../types.js").AuthLocalOAuthProvider>} dependencies.oauthProvidersById
 * @param {import("@jskit-ai/auth-core/server/types").AuthProfileProjector} dependencies.profileProjector
 * @param {ReturnType<typeof import("./securityStatus.js").createLocalSecurityStatus>} dependencies.securityStatus
 * @param {import("../types.js").AuthLocalSessions} dependencies.sessions
 * @param {Record<string, object>} [dependencies.identityKeySets] Keys in place of Apple's and Google's published ones,
 *   by provider; for tests.
 */
function createLocalOAuthFlows({
  backend,
  config,
  firstAccountSetup,
  invitationContextResolver,
  logger,
  oauthProvidersById,
  profileProjector,
  securityStatus,
  sessions,
  identityKeySets = PUBLISHED_IDENTITY_KEYS
}) {
  const { isStagingOrProduction, oauthEnabled } = config;
  const OAUTH_ATTEMPT_COOKIE = hostOnlyCookieName(OAUTH_ATTEMPT_COOKIE_NAME, isStagingOrProduction);
  const oauthRedirectUri = oauthEnabled ? `${config.appPublicUrl.replace(/\/$/u, "")}${OAUTH_REDIRECT_PATH}` : "";
  const appOrigin = oauthEnabled ? new URL(config.appPublicUrl).origin : "";
  const oauthClients = createOAuthClients({ logger });
  const appleRedirectUri = oauthEnabled ? `${config.appPublicUrl.replace(/\/$/u, "")}${APPLE_REDIRECT_PATH}` : "";
  const nativeIdentities = createNativeIdentityVerifier({ audiences: config.nativeSignInAudiences, keySets: identityKeySets });
  let appleKeys = identityKeySets.apple || null;

  /** @param {{ id: string }} provider */
  function redirectUriFor(provider) {
    return provider.id === "apple" ? appleRedirectUri : oauthRedirectUri;
  }

  function requireOAuthProvider(value) {
    const provider = oauthProvidersById.get(String(value || "").trim().toLowerCase());
    if (!provider) {
      throw new AppError(400, "This sign-in provider is not available.", { code: "auth.local.oauth.providerInvalid" });
    }
    return provider;
  }

  /**
   * The attempt (state, nonce, PKCE verifier) is stored server-side under the
   * hash of a random key that only the starting browser holds in a cookie. A
   * sign-in started from an invitation keeps its token, and one started with the
   * first account's setup code keeps its hash, for the sign-in's end.
   */
  async function beginOAuthAttempt(provider, { intent, userId = "", returnTo, invitationToken = "", setupCode = "" }) {
    const browserKey = randomToken(32);
    const attempt = {
      browserKeyHash: sha256Base64url(browserKey),
      provider: provider.id,
      intent,
      userId,
      state: randomToken(32),
      nonce: randomToken(32),
      codeVerifier: randomToken(32),
      returnTo: normalizeReturnToPath(returnTo, { fallback: "/", allowedOrigins: [appOrigin] }),
      invitationToken: String(invitationToken || "").trim(),
      setupCodeHash: firstAccountSetup.hashOf(setupCode),
      expiresAt: isoFromNow(OAUTH_ATTEMPT_TTL_SECONDS)
    };
    const url = await oauthClients.authorizationUrl(provider, { ...attempt, redirectUri: redirectUriFor(provider) });
    await backend.withTransaction(async (tx) => {
      await tx.oauthAttempts.deleteExpired(new Date().toISOString());
      await tx.oauthAttempts.create(attempt);
    });
    return { provider: provider.id, returnTo: attempt.returnTo, url, attempt: browserKey };
  }

  async function oauthStart(input) {
    return beginOAuthAttempt(requireOAuthProvider(input.provider), {
      intent: "login",
      returnTo: input.returnTo,
      invitationToken: input.invitationToken,
      setupCode: input.setupCode
    });
  }

  async function startProviderLink(request, input) {
    const userId = await sessions.requireNormalSessionUserId(request);
    return beginOAuthAttempt(requireOAuthProvider(input.provider), { intent: "link", userId, returnTo: input.returnTo });
  }

  // The attempt cookie takes AUTH_COOKIE_SAME_SITE as the session cookies do, strict too: the provider's cross-site
  // return only loads the login page, and the cookie is read by that page's same-origin POST /api/oauth/complete,
  // which carries Strict cookies.
  function writeOAuthStartCookies(reply, result) {
    if (reply && result?.attempt) {
      reply.setCookie(OAUTH_ATTEMPT_COOKIE, result.attempt, cookieOptions(config, OAUTH_ATTEMPT_TTL_SECONDS));
    }
  }

  function clearOAuthStartCookies(reply) {
    if (reply) {
      reply.clearCookie(OAUTH_ATTEMPT_COOKIE, cookieOptions(config, 0));
    }
  }

  /**
   * The invitation a sign-in started from, as the invitation context resolver resolves it for the account, or null.
   * An invitation never fails a sign-in: one it refuses (used, expired, withdrawn, for another address) is none.
   * @param {string} token
   * @param {string} email
   */
  async function signInInvitation(token, email) {
    if (!token) {
      return null;
    }
    try {
      return await invitationContextResolver.resolveInvitationContext({ token, email });
    } catch (error) {
      // A refusal (4xx) is expected; anything else is worth a look.
      if (!(error?.statusCode >= 400 && error.statusCode < 500)) {
        logger.warn({ error }, "The invitation a provider sign-in started from could not be read; it signs in without it.");
      }
      return null;
    }
  }

  /**
   * Subject first, then a verified email that matches an existing user whose
   * address is confirmed (or that has no password), then a new user created
   * like register (the app's first account by users.createFirst when the setup
   * code admitted it), its address confirmed; profile sync then provisions it as usual,
   * told of the invitation the sign-in started from.
   * The sign-in, and the refusal of a disabled account, are sign-in events.
   */
  async function signInWithOAuthIdentity(identity, request, invitationToken = "", setupCodeHash = "") {
    await firstAccountSetup.start();
    // With self-registration off, someone new joins only by an invitation a feature resolved for their address, as a
    // registration does, or as the app's first account.
    const invited = !config.selfRegistration && invitationContextResolver !== invitationAsGiven &&
      Boolean(await signInInvitation(invitationToken, identity.email));
    const result = await backend.withTransaction(async (tx) => {
      const linked = await tx.identities.findByProviderSubject(identity.provider, identity.providerSubject);
      let user = linked ? await tx.users.findById(linked.userId) : await tx.users.findByEmail(identity.email);
      const registered = !linked && !user;
      if (registered) {
        const input = {
          id: createId("usr"),
          email: identity.email,
          displayName: normalizeDisplayName(identity.name, identity.email),
          password: NO_PASSWORD,
          // The provider vouched for the address.
          emailVerifiedAt: new Date().toISOString()
        };
        // Admitted by the setup code, it is created as the app's first account only while the app has none, so of
        // two at once, on one server or several, exactly one is; createFirst answers null for the other, which is not
        // the first after all and signs up as any other provider sign-up.
        const first = await firstAccountSetup.admitOAuthAccount(tx, setupCodeHash);
        user = first ? await tx.users.createFirst(input) : null;
        if (!user && !config.selfRegistration && !invited && (await tx.users.hasAny())) {
          throw registrationClosedError();
        }
        user ||= await tx.users.create(input);
      }
      if (!user) {
        throw new AppError(401, "This account can't sign in.", { code: "auth.local.oauth.accountUnavailable" });
      }
      if (user.disabled) {
        return { disabled: user };
      }
      // A matching address joins only an account that proved it owns it, or one with no password (a provider made it,
      // for a verified address). Otherwise whoever registered the address first, unconfirmed, would keep the password
      // and sessions of the account its real owner then signs in to; refusing changes nothing of the account.
      if (!linked && !registered && hasPassword(user) && !user.emailVerifiedAt) {
        throw new AppError(409, "An account with this email address exists, but its address was never confirmed. Sign in with its password and link this provider in your account settings, or reset its password from the email link.", {
          code: "auth.local.oauth.emailUnconfirmed"
        });
      }
      if (!linked) {
        await tx.identities.create({
          userId: user.id,
          provider: identity.provider,
          providerSubject: identity.providerSubject,
          email: identity.email
        });
      }
      return { user, registered, session: await sessions.createSessionForUser(tx, user, { request }) };
    });
    const method = { method: "provider", provider: identity.provider };
    if (result.disabled) {
      const { id: userId, email } = result.disabled;
      sessions.recordSignInEvent("failed", { ...method, reason: "disabled", userId, email }, request);
      throw accountDisabledError(result.disabled);
    }
    if (result.registered) {
      firstAccountSetup.accountCreated();
    }
    sessions.recordSignInEvent("signedIn", { ...method, userId: result.user.id, email: result.user.email }, request);
    const invitation = await signInInvitation(invitationToken, result.user.email);
    const profileOptions = invitation ? { source: invitation.source || "workspace-invite", invitation } : {};
    return {
      ...(await buildAuthPayload({ user: result.user, session: result.session, profileProjector, profileOptions })),
      registered: result.registered
    };
  }

  async function linkOAuthIdentity(request, attempt, identity, provider) {
    const authResult = await sessions.authenticateRequest(request);
    if (authResult.authenticated !== true || authResult.actor.providerUserId !== attempt.userId) {
      throw createAuthError(AUTH_TEXTS.sessionRequired);
    }
    const user = await backend.withTransaction(async (tx) => {
      const linked = await tx.identities.findByProviderSubject(identity.provider, identity.providerSubject);
      if (linked && linked.userId !== attempt.userId) {
        throw new AppError(409, `This ${provider.label} account is already linked to another account.`, {
          code: "auth.local.oauth.identityTaken",
          params: { provider: provider.label }
        });
      }
      if (!linked) {
        await tx.identities.create({
          userId: attempt.userId,
          provider: identity.provider,
          providerSubject: identity.providerSubject,
          email: identity.email
        });
      }
      return tx.users.findById(attempt.userId);
    });
    return buildAuthPayload({ user, session: null, profileProjector });
  }

  async function oauthComplete(input, request) {
    const errorCode = String(input.error || input.error_code || "").trim();
    if (errorCode) {
      throw errorCode === "access_denied"
        ? new AppError(401, "Sign-in was cancelled.", { code: "auth.local.oauth.cancelled" })
        : new AppError(401, "Sign-in was not completed. Start again.", { code: "auth.local.oauth.incomplete" });
    }
    // A browser holds its attempt's key in a cookie; an app, which sends no cookies, holds it itself and sends it back.
    const browserKey = request?.authCredentials === "app"
      ? String(input.attempt || "").trim()
      : String(safeRequestCookies(request)[OAUTH_ATTEMPT_COOKIE] || "").trim();
    // Taking an attempt deletes it, so each one completes at most once.
    const attempt = browserKey
      ? await backend.withTransaction((tx) => tx.oauthAttempts.take(sha256Base64url(browserKey)))
      : null;
    const state = String(input.state || "");
    // The provider is the one this attempt started with, whatever the callback names.
    const provider = attempt ? oauthProvidersById.get(attempt.provider) : null;
    if (!provider || isExpiredIso(attempt.expiresAt) || !state || state !== attempt.state) {
      throw new AppError(400, "This sign-in took too long or started in another browser. Start again.", {
        code: "auth.local.oauth.expired"
      });
    }
    const code = String(input.code || "").trim();
    if (!code) {
      throw new AppError(400, "OAuth code is required.", { code: "auth.local.oauth.codeRequired" });
    }
    const callbackUrl = new URL(redirectUriFor(provider));
    callbackUrl.searchParams.set("code", code);
    callbackUrl.searchParams.set("state", state);
    if (input.iss) {
      callbackUrl.searchParams.set("iss", String(input.iss));
    }
    const identity = await oauthClients.verifiedIdentity(provider, { callbackUrl, attempt, user: input.user });
    const result = attempt.intent === "link"
      ? await linkOAuthIdentity(request, attempt, identity, provider)
      : await signInWithOAuthIdentity(identity, request, attempt.invitationToken, attempt.setupCodeHash);
    return { ...result, provider: provider.id, returnTo: attempt.returnTo };
  }

  /**
   * A nonce for one sign-in from the phone's own Apple or Google sheet: single use, ten minutes. The app passes it to
   * the sheet, and the identity token must carry it (or, from Apple, its SHA-256).
   */
  async function nativeSignInNonce() {
    const nonce = randomToken(32);
    await backend.withTransaction(async (tx) => {
      await tx.oauthAttempts.deleteExpired(new Date().toISOString());
      await tx.oauthAttempts.create({
        browserKeyHash: sha256Base64url(nonce),
        provider: "native",
        intent: "native",
        userId: "",
        state: "",
        nonce,
        codeVerifier: "",
        returnTo: "/",
        invitationToken: "",
        expiresAt: isoFromNow(NATIVE_NONCE_TTL_SECONDS)
      });
    });
    return { nonce };
  }

  /**
   * Signs an app in with the identity token the phone's Apple or Google sheet gave it: the server checks it (keys,
   * issuer, audience, age, nonce) and signs the verified subject in as a provider sign-in, with the app's tokens.
   * The plugin never decides who the person is. Apple's sheet gives the name only on the first sign-in, as `name`.
   * @param {{ provider: string, idToken: string, nonce: string, name?: string }} input
   * @param {object} request
   */
  async function nativeSignIn(input, request) {
    if (request?.authCredentials !== "app") {
      throw new AppError(400, "This sign-in is for the app.", { code: "auth.local.native.appOnly" });
    }
    const nonce = String(input.nonce || "");
    const issued = nonce ? await backend.withTransaction((tx) => tx.oauthAttempts.take(sha256Base64url(nonce))) : null;
    if (!issued || issued.intent !== "native" || isExpiredIso(issued.expiresAt)) {
      throw new AppError(400, "This sign-in took too long. Start again.", { code: "auth.local.native.expired" });
    }
    const identity = await nativeIdentities.verify(String(input.provider || ""), String(input.idToken || ""), nonce);
    const name = identity.name || String(input.name || "").trim().slice(0, 160);
    const result = await signInWithOAuthIdentity({ ...identity, name }, request);
    return { ...result, provider: identity.provider };
  }

  /**
   * Apple's server-to-server notification: when the person stops using Sign in with Apple for the app, or deletes
   * their Apple account, every session of the account it signed in ends; a deleted Apple account is also unlinked.
   * @param {string} payload The notification's signed `payload`.
   */
  async function appleNotification(payload) {
    const apple = oauthProvidersById.get("apple");
    const clientIds = [...new Set([...(apple ? [apple.clientId] : []), ...config.nativeSignInAudiences.apple])];
    if (clientIds.length < 1) {
      throw new AppError(404, "Sign in with Apple is not configured.", { code: "auth.local.apple.unconfigured" });
    }
    appleKeys ??= appleKeySet();
    const event = await readAppleNotification(payload, { clientIds, keySet: appleKeys });
    if (event.type !== "consent-revoked" && event.type !== "account-delete") {
      return { ok: true };
    }
    await backend.withTransaction(async (tx) => {
      const identity = await tx.identities.findByProviderSubject("apple", event.sub);
      if (!identity) {
        return;
      }
      await tx.sessions.revokeForUser(identity.userId);
      if (event.type === "account-delete") {
        await tx.identities.deleteForUser(identity.userId, "apple");
      }
    });
    return { ok: true };
  }

  async function unlinkProvider(request, input) {
    const userId = await sessions.requireNormalSessionUserId(request);
    const provider = requireOAuthProvider(input.provider);
    await backend.withTransaction(async (tx) => {
      const user = await tx.users.findById(userId);
      const identities = await tx.identities.listForUser(userId);
      if (!identities.some((identity) => identity.provider === provider.id)) {
        throw new AppError(404, `${provider.label} is not linked to this account.`, {
          code: "auth.local.oauth.notLinked",
          params: { provider: provider.label }
        });
      }
      const otherMethodRemains = hasPassword(user) || identities.some(
        (identity) => identity.provider !== provider.id && oauthProvidersById.has(identity.provider)
      );
      if (!otherMethodRemains) {
        throw new AppError(409, "Add a password or link another sign-in method before removing this one.", {
          code: "auth.local.oauth.lastMethod"
        });
      }
      await tx.identities.deleteForUser(userId, provider.id);
    });
    return { securityStatus: await securityStatus.securityStatusForUser(userId) };
  }

  return Object.freeze({
    oauthStart,
    startProviderLink,
    writeOAuthStartCookies,
    clearOAuthStartCookies,
    oauthComplete,
    nativeSignInNonce,
    nativeSignIn,
    appleNotification,
    unlinkProvider
  });
}

export { createLocalOAuthFlows };
