import { AUTH_TEXTS, createAuthError } from "@jskit-ai/auth-core/server/authTexts";
import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { hostOnlyCookieName } from "@jskit-ai/auth-core/server/utils";
import { FRAME_SESSION_PURPOSE, ONE_OFF_SESSION_PURPOSE, buildSessionAuthPayload, isAuthenticatingSession } from "./authPayloads.js";
import { createId, isExpiredIso, isoFromNow, nowSeconds, randomToken, sha256Base64url, signToken, verifySignedToken } from "./tokens.js";
import { resolveServiceKeyCall, serviceKeyRefusal } from "./serviceKeys.js";

const ACCESS_TOKEN_COOKIE_NAME = "jskit_local_access_token";
const REFRESH_TOKEN_COOKIE_NAME = "jskit_local_refresh_token";
const RECOVERY_TOKEN_COOKIE_NAME = "jskit_local_recovery_token";
const ACCESS_TTL_SECONDS = 15 * 60;
const REFRESH_TTL_SECONDS = 60 * 60 * 24 * 30;
// A session is noted as seen again at most this often, so most requests write nothing.
const SEEN_AGAIN_AFTER_MS = 5 * 60 * 1000;
// The longest browser description a session keeps.
const USER_AGENT_MAX_LENGTH = 512;

function safeRequestCookies(request) {
  return request && request.cookies && typeof request.cookies === "object" ? request.cookies : {};
}

/**
 * Where a request comes from, as its session keeps it: the client's address and its browser's description, each ""
 * when the request does not say (an internal call has no request).
 * @param {{ ip?: string, headers?: Record<string, unknown> } | null | undefined} request
 */
function requestClient(request) {
  return {
    ip: String(request?.ip || ""),
    userAgent: String(request?.headers?.["user-agent"] || "").slice(0, USER_AGENT_MAX_LENGTH)
  };
}

/**
 * How a session was signed in, as an authenticated request's answer gives it: when (`at`, the session's creation, which
 * a refresh never renews), from where (`ip` and `userAgent`, the request that signed it in, each "" when unknown, as
 * for a session from before sessions kept them or one signed in without a request) and why (`purpose`).
 * @param {{ createdAt?: string, signInIp?: string, signInUserAgent?: string, purpose?: string }} session
 * @returns {import("@jskit-ai/auth-core/server/types").AuthSessionSignIn}
 */
function sessionSignIn(session) {
  return Object.freeze({
    at: session.createdAt || "",
    ip: session.signInIp || "",
    userAgent: session.signInUserAgent || "",
    purpose: session.purpose || "normal"
  });
}

/**
 * When the account's password and email last changed, as an authenticated request's answer gives it: each "" when it
 * has not since local auth kept it.
 * @param {{ passwordChangedAt?: string, emailChangedAt?: string }} user
 * @returns {import("@jskit-ai/auth-core/server/types").AuthCredentialsChangedAt}
 */
function credentialsChangedAt(user) {
  return Object.freeze({
    password: user.passwordChangedAt || "",
    email: user.emailChangedAt || ""
  });
}

/**
 * The `auth.local.sign-in-events` default when no feature provides one: local auth logs each sign-in event.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} logger
 * @returns {import("../types.js").AuthLocalSignInEvents}
 */
function createLoggedSignInEvents(logger) {
  return async function logSignInEvent(event) {
    logger.info({ signInEvent: event }, `Local auth sign-in: ${event.type}.`);
  };
}

function unauthenticatedAuthResult(clearSession = false) {
  return {
    authenticated: false,
    clearSession: Boolean(clearSession),
    session: null,
    transientFailure: false
  };
}

/**
 * A local auth cookie: httpOnly at Path=/, Secure in staging and production, with the application's SameSite
 * (AUTH_COOKIE_SAME_SITE).
 * @param {Pick<import("../types.js").AuthLocalConfig, "isStagingOrProduction" | "cookieSameSite">} config
 * @param {number} maxAge
 */
function cookieOptions({ isStagingOrProduction, cookieSameSite }, maxAge) {
  return {
    path: "/",
    httpOnly: true,
    sameSite: cookieSameSite,
    secure: isStagingOrProduction,
    maxAge
  };
}

/** @param {Pick<import("../types.js").AuthLocalConfig, "isStagingOrProduction" | "cookieSameSite">} config */
function clearCookieOptions(config) {
  return [cookieOptions(config, 0), { ...cookieOptions(config, 0), path: "/api" }];
}

function buildAccessToken({ user, session, secret, ttlSeconds = ACCESS_TTL_SECONDS }) {
  const issuedAt = nowSeconds();
  return signToken(
    {
      iss: "jskit-auth-local",
      aud: "authenticated",
      sub: user.id,
      sid: session.id,
      purpose: session.purpose || "normal",
      email: user.email,
      iat: issuedAt,
      exp: issuedAt + ttlSeconds,
      jti: randomToken(12)
    },
    secret
  );
}

/**
 * What an app receives for a session: its tokens, in the answer's body.
 * @param {{ access_token: string, refresh_token: string, expires_in: number }} session
 */
function appSessionTokens(session) {
  return {
    accessToken: String(session.access_token || ""),
    refreshToken: String(session.refresh_token || ""),
    expiresIn: Number(session.expires_in || ACCESS_TTL_SECONDS)
  };
}

/** @param {{ user: object, session: object, refreshToken: string, secret: string }} input */
function buildSessionPayload({ user, session, refreshToken, secret }) {
  const accessToken = buildAccessToken({ user, session, secret });
  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_in: ACCESS_TTL_SECONDS,
    token_type: "bearer",
    purpose: session.purpose || "normal"
  };
}

/**
 * The sessions of local auth: creating one, authenticating a request from its
 * cookies, writing and clearing those cookies, and revoking sessions. An
 * authenticated request's answer names its session (`sessionId`), when the
 * session last proved its second factor (`secondFactorAt`, "" when it has not),
 * how it was signed in (`signIn`) and when the account's password and email
 * last changed (`credentialsChangedAt`). A session keeps where it was last seen
 * from (`ip`, `userAgent`) and when (`lastSeenAt`): the request that signed it
 * in, then one that finds it more than five minutes later. It also keeps where
 * it was signed in from (`signInIp`, `signInUserAgent`), written once and never
 * again. Each sign-in, and each refused one, is an event for the application's
 * `auth.local.sign-in-events` (recordSignInEvent).
 * @param {object} dependencies
 * @param {boolean} dependencies.appProfileProjection True when the application keeps profiles.
 * @param {import("../types.js").AuthLocalBackend} dependencies.backend
 * @param {import("../types.js").AuthLocalConfig} dependencies.config
 * @param {import("../types.js").AuthLocalDeliveries} dependencies.deliveries Hands each sign-in event over after the
 *   request has answered.
 * @param {import("@jskit-ai/auth-core/server/types").AuthProfileProjector} dependencies.profileProjector
 * @param {import("../types.js").AuthLocalSignInEvents} dependencies.signInEvents The `auth.local.sign-in-events`, or
 *   one made by createLoggedSignInEvents.
 */
function createLocalSessions({ appProfileProjection, backend, config, deliveries, profileProjector, signInEvents }) {
  if (!signInEvents) {
    throw new TypeError("createLocalSessions() takes signInEvents, the auth.local.sign-in-events function each sign-in event is given.");
  }
  const { devAuth, isStagingOrProduction } = config;
  // Staging and production cookies are Secure, so they are also host-only __Host- cookies.
  const ACCESS_TOKEN_COOKIE = hostOnlyCookieName(ACCESS_TOKEN_COOKIE_NAME, isStagingOrProduction);
  const REFRESH_TOKEN_COOKIE = hostOnlyCookieName(REFRESH_TOKEN_COOKIE_NAME, isStagingOrProduction);
  const RECOVERY_TOKEN_COOKIE = hostOnlyCookieName(RECOVERY_TOKEN_COOKIE_NAME, isStagingOrProduction);

  /**
   * A new session of the user, signed in and seen now from where the request that signs it in comes from.
   * @param {import("../types.js").AuthLocalBackendTransaction} tx
   * @param {{ id: string }} user
   * @param {{ purpose?: string, ttlSeconds?: number, request?: object | null }} [options]
   */
  async function createSessionForUser(tx, user, { purpose = "normal", ttlSeconds = REFRESH_TTL_SECONDS, request = null } = {}) {
    const refreshToken = randomToken(36);
    const client = requestClient(request);
    const session = await tx.sessions.create({
      id: createId("ses"),
      userId: user.id,
      tokenHash: sha256Base64url(refreshToken),
      purpose,
      expiresAt: isoFromNow(ttlSeconds),
      ...client,
      lastSeenAt: new Date().toISOString(),
      signInIp: client.ip,
      signInUserAgent: client.userAgent
    });
    return buildSessionPayload({
      user,
      session,
      refreshToken,
      secret: config.sessionSecret
    });
  }

  /**
   * A session found more than five minutes after it was last seen is seen again now, from where the request comes
   * from; a request that does not say keeps where it was last seen from. Where it was signed in from stays.
   * @param {import("../types.js").AuthLocalBackendTransaction} tx
   * @param {{ id: string, lastSeenAt?: string }} session
   * @param {object | null} request
   */
  async function noteSessionSeen(tx, session, request) {
    const now = Date.now();
    if (session.lastSeenAt && now - Date.parse(session.lastSeenAt) < SEEN_AGAIN_AFTER_MS) {
      return;
    }
    await tx.sessions.touch(session.id, { lastSeenAt: new Date(now).toISOString(), ...requestClient(request) });
  }

  // A request's session and user are read with no transaction around them: each read sees the latest rows, so a
  // session revoked or an account disabled is refused from the next request on.
  async function resolveValidSessionByRefreshToken(refreshToken, request) {
    const tokenHash = sha256Base64url(refreshToken);
    return backend.withRecords(async (tx) => {
      const session = await tx.sessions.findByTokenHash(tokenHash);
      if (!session || session.revokedAt || isExpiredIso(session.expiresAt)) {
        return null;
      }
      const user = await tx.users.findById(session.userId);
      if (!user || user.disabled) {
        return null;
      }
      await noteSessionSeen(tx, session, request);
      return {
        user,
        session
      };
    });
  }

  // One authentication per request: the route's auth policy and the handlers it runs (security status, a display
  // name change, a password change, ...) share the first answer for the same request object instead of reading the
  // session, the user and the profile again. A request that revokes sessions forgets its answer, so a later check in
  // it reads them again, and every new request reads them afresh, so sign-out, revocation and disabling still apply
  // from the next request on.
  const requestAuthentications = new WeakMap();

  async function authenticateRequest(request, { syncProfile = true } = {}) {
    // A check without profile synchronization does not answer for a synchronizing one, and only an object can be
    // remembered.
    if (!syncProfile || !request || typeof request !== "object") {
      return authenticateFromCredentials(request, { syncProfile });
    }
    if (!requestAuthentications.has(request)) {
      const answer = authenticateFromCredentials(request, { syncProfile });
      requestAuthentications.set(request, answer);
      // A failure is not remembered: a later check in the request tries again.
      answer.catch(() => {
        if (requestAuthentications.get(request) === answer) {
          requestAuthentications.delete(request);
        }
      });
    }
    return requestAuthentications.get(request);
  }

  /** The request revoked sessions: a later authentication in it reads its session again. */
  function forgetRequestAuthentication(request) {
    requestAuthentications.delete(request);
  }

  /** The request changed its own user's profile: a later authentication in it answers the new `actor`. */
  function updateRequestActor(request, actor) {
    const answer = requestAuthentications.get(request);
    if (answer) {
      requestAuthentications.set(request, answer.then((result) => (result.authenticated ? { ...result, actor } : result)));
    }
  }

  /**
   * A request is authenticated by the credentials its route takes (auth-core sets `request.authCredentials`): a bearer
   * route by its service key and the user it acts as alone, every other route by its cookies alone.
   */
  function authenticateFromCredentials(request, options) {
    if (request?.authCredentials === "bearer") return authenticateFromServiceKey(request, options);
    if (request?.authCredentials === "app") return authenticateFromAppToken(request, options);
    if (request?.authCredentials === "link") return authenticateFromLinkedSession(request, options);
    return authenticateFromCookies(request, options);
  }

  /**
   * An app's request: its access token in the Authorization header, and nothing else. It never refreshes on its own;
   * the app refreshes with its refresh token (refreshAppSession) when an access token is refused.
   */
  async function authenticateFromAppToken(request, { syncProfile }) {
    const accessToken = /^Bearer\s+(.+)$/iu.exec(String(request?.headers?.authorization || ""))?.[1]?.trim() || "";
    const answer = accessToken ? await authenticateAccessToken(accessToken, request, { syncProfile }) : null;
    return answer ? { ...answer, credentials: "app" } : unauthenticatedAuthResult();
  }

  /**
   * A signed link's request (auth-core checked its signature and path): signed in through the session that asked for
   * the link, while that session lives and its user is the link's.
   */
  async function authenticateFromLinkedSession(request, { syncProfile }) {
    const { sessionId, userId } = request.linkedSession || {};
    const answer = sessionId && userId ? await authenticateSession(sessionId, userId, request, { syncProfile }) : null;
    return answer ? { ...answer, credentials: "link" } : unauthenticatedAuthResult();
  }

  /**
   * A frame's own session, for a signed link's request (credentials "link"): a new session of the link's user, which
   * lasts no longer than the session that asked for the link, written as the frame's cookies. Refused (401) when the
   * request did not come by a signed link or its session has ended.
   * @param {object} request
   */
  async function startFrameSession(request) {
    const { sessionId, userId } = request?.authCredentials === "link" ? request.linkedSession || {} : {};
    const session = sessionId && userId
      ? await backend.withRecords(async (tx) => {
        const origin = await tx.sessions.findById(sessionId);
        if (!origin || origin.revokedAt || isExpiredIso(origin.expiresAt) || String(origin.userId) !== userId ||
            !isAuthenticatingSession(origin)) {
          return null;
        }
        const user = await tx.users.findById(userId);
        if (!user || user.disabled) {
          return null;
        }
        const remaining = Math.floor((Date.parse(origin.expiresAt) - Date.now()) / 1000);
        return createSessionForUser(tx, user, {
          purpose: FRAME_SESSION_PURPOSE,
          ttlSeconds: Math.min(REFRESH_TTL_SECONDS, remaining),
          request
        });
      })
      : null;
    if (!session) {
      throw new AppError(401, "This link has expired or is not valid.", { code: "auth.local.frame.linkInvalid" });
    }
    return { session };
  }

  /**
   * The answer an access token signs in with, or null when it is not valid: its session alive, its user enabled.
   * @param {string} accessToken
   * @param {object | null} request
   * @param {{ syncProfile: boolean }} options
   */
  async function authenticateAccessToken(accessToken, request, { syncProfile }) {
    const payload = verifySignedToken(accessToken, config.sessionSecret);
    if (!payload?.sid || !payload?.sub) {
      return null;
    }
    return authenticateSession(String(payload.sid), String(payload.sub), request, { syncProfile });
  }

  /**
   * The answer a session signs its user in with, or null when the session is not alive or not that user's.
   * @param {string} sessionId
   * @param {string} userId
   * @param {object | null} request
   * @param {{ syncProfile: boolean }} options
   */
  async function authenticateSession(sessionId, userId, request, { syncProfile }) {
    const resolved = await backend.withRecords(async (tx) => {
      const session = await tx.sessions.findById(sessionId);
      if (!session || session.revokedAt || isExpiredIso(session.expiresAt) || String(session.userId) !== userId) {
        return null;
      }
      const user = await tx.users.findById(userId);
      if (!user || user.disabled) {
        return null;
      }
      await noteSessionSeen(tx, session, request);
      return { user, session };
    });
    if (!resolved || !isAuthenticatingSession(resolved.session)) {
      return null;
    }
    // An ordinary request: its session and user are read above; the profile is synchronized only when it changed.
    const authPayload = await buildSessionAuthPayload({
      appProfileProjection,
      devAuth,
      profileProjector,
      request,
      session: resolved.session,
      user: resolved.user,
      syncProfile,
      onlyWhenChanged: true
    });
    if (!authPayload) {
      return unauthenticatedAuthResult(true);
    }
    return {
      authenticated: true,
      ...authPayload,
      session: null,
      sessionId: resolved.session.id,
      secondFactorAt: resolved.session.secondFactorAt || "",
      sessionPurpose: resolved.session.purpose || "normal",
      signIn: sessionSignIn(resolved.session),
      credentialsChangedAt: credentialsChangedAt(resolved.user),
      clearSession: false,
      transientFailure: false
    };
  }

  /**
   * A key's call (serviceKeys.js): a service key's signed in as the active user its Act-As-User names, never as the
   * key's own service user; a user key's as its own user alone. It carries the key as `via` (its user, their name, the
   * key's id and kind), so a record says which key acted. It refreshes nothing and writes no cookie; its sign-in has no
   * address and no second factor, so a route that asks for either refuses it.
   */
  async function authenticateFromServiceKey(request, { syncProfile }) {
    const resolved = await resolveServiceKeyCall({ backend, sessionSecret: config.sessionSecret }, request);
    if ("refusal" in resolved) return serviceKeyRefusal(resolved.refusal, resolved.actAs);
    const authPayload = await buildSessionAuthPayload({
      appProfileProjection,
      devAuth,
      profileProjector,
      request,
      session: resolved.key,
      user: resolved.user,
      syncProfile,
      onlyWhenChanged: true
    });
    if (!authPayload) return serviceKeyRefusal("actAsUnknown", String(resolved.user.id));
    return {
      authenticated: true,
      ...authPayload,
      credentials: "bearer",
      via: Object.freeze({
        userId: String(resolved.keyUser.id),
        name: resolved.keyUser.displayName,
        keyId: String(resolved.key.id),
        kind: resolved.key.purpose
      }),
      session: null,
      sessionId: resolved.key.id,
      secondFactorAt: "",
      sessionPurpose: resolved.key.purpose,
      signIn: sessionSignIn(resolved.key),
      credentialsChangedAt: credentialsChangedAt(resolved.user),
      clearSession: false,
      transientFailure: false
    };
  }

  async function authenticateFromCookies(request, { syncProfile }) {
    const cookies = safeRequestCookies(request);
    const accessToken = String(cookies[ACCESS_TOKEN_COOKIE] || "").trim();
    const refreshToken = String(cookies[REFRESH_TOKEN_COOKIE] || "").trim();

    if (accessToken) {
      const answer = await authenticateAccessToken(accessToken, request, { syncProfile });
      if (answer) {
        return answer;
      }
    }

    if (!refreshToken) {
      return unauthenticatedAuthResult(Boolean(accessToken));
    }

    const resolved = await resolveValidSessionByRefreshToken(refreshToken, request);
    if (!resolved) {
      return unauthenticatedAuthResult(true);
    }

    if (!isAuthenticatingSession(resolved.session)) {
      return unauthenticatedAuthResult();
    }

    const authPayload = await buildSessionAuthPayload({
      appProfileProjection,
      devAuth,
      profileProjector,
      request,
      session: resolved.session,
      user: resolved.user,
      syncProfile
    });
    if (!authPayload) {
      return unauthenticatedAuthResult(true);
    }

    return {
      authenticated: true,
      ...authPayload,
      session: buildSessionPayload({
        user: resolved.user,
        session: resolved.session,
        refreshToken,
        secret: config.sessionSecret
      }),
      sessionId: resolved.session.id,
      secondFactorAt: resolved.session.secondFactorAt || "",
      sessionPurpose: resolved.session.purpose || "normal",
      signIn: sessionSignIn(resolved.session),
      credentialsChangedAt: credentialsChangedAt(resolved.user),
      clearSession: false,
      transientFailure: false
    };
  }

  async function requireNormalSessionUserId(request) {
    const authResult = await authenticateRequest(request);
    if (authResult.authenticated !== true || authResult.sessionPurpose !== "normal") {
      throw createAuthError(AUTH_TEXTS.sessionRequired);
    }
    return authResult.actor.providerUserId;
  }

  /** The access token of the request's recovery session, or "" when it has none. */
  function readRecoveryAccessToken(request) {
    return String(safeRequestCookies(request)[RECOVERY_TOKEN_COOKIE] || "").trim();
  }

  function hasAccessTokenCookie(request) {
    return Boolean(safeRequestCookies(request)[ACCESS_TOKEN_COOKIE] || safeRequestCookies(request)[RECOVERY_TOKEN_COOKIE]);
  }

  function hasSessionCookie(request) {
    const cookies = safeRequestCookies(request);
    return Boolean(cookies[ACCESS_TOKEN_COOKIE] || cookies[REFRESH_TOKEN_COOKIE] || cookies[RECOVERY_TOKEN_COOKIE]);
  }

  function writeSessionCookies(reply, session) {
    if (!reply || !session) {
      return;
    }
    // An app keeps its tokens itself: they go in the answer's body (auth-core adds request.appSession to it), never
    // in cookies, which an app's requests do not carry.
    if (reply.request?.authCredentials === "app") {
      reply.request.appSession = appSessionTokens(session);
      return;
    }
    const accessToken = String(session.access_token || "");
    const refreshToken = String(session.refresh_token || "");
    const purpose = String(session.purpose || "normal");
    const isRecoverySession = purpose === "recovery";
    const accessMaxAge = Number(session.expires_in || ACCESS_TTL_SECONDS);
    const refreshMaxAge = isRecoverySession ? accessMaxAge : REFRESH_TTL_SECONDS;
    // A frame's session lives in a frame of another site's page (an app's screens): its cookies go with that frame's
    // requests only as SameSite=None, Secure, and Partitioned keeps them in the frame's own cookie jar.
    const options = (maxAge) => (purpose === FRAME_SESSION_PURPOSE
      ? { ...cookieOptions(config, maxAge), sameSite: "none", secure: true, partitioned: true }
      : cookieOptions(config, maxAge));
    if (accessToken) {
      reply.setCookie(isRecoverySession ? RECOVERY_TOKEN_COOKIE : ACCESS_TOKEN_COOKIE, accessToken, options(accessMaxAge));
    }
    if (refreshToken) {
      reply.setCookie(REFRESH_TOKEN_COOKIE, refreshToken, options(refreshMaxAge));
    }
  }

  function clearSessionCookies(reply) {
    if (!reply || reply.request?.authCredentials === "app") {
      return;
    }
    for (const options of clearCookieOptions(config)) {
      // A __Host- cookie only exists at Path=/.
      if (options.path === "/" || !isStagingOrProduction) {
        reply.clearCookie(ACCESS_TOKEN_COOKIE, options);
        reply.clearCookie(REFRESH_TOKEN_COOKIE, options);
        reply.clearCookie(RECOVERY_TOKEN_COOKIE, options);
      }
    }
  }

  async function logout(request) {
    const cookies = safeRequestCookies(request);
    const refreshToken = String(cookies[REFRESH_TOKEN_COOKIE] || "").trim();
    if (!refreshToken) {
      return {
        ok: true,
        clearSession: true
      };
    }
    await backend.withTransaction(async (tx) => {
      const session = await tx.sessions.findByTokenHash(sha256Base64url(refreshToken));
      if (session) {
        await tx.sessions.revoke(session.id);
      }
    });
    forgetRequestAuthentication(request);
    return {
      ok: true,
      clearSession: true
    };
  }

  /**
   * An app's new tokens for its refresh token, which rotates: the token given is spent, and the session keeps its hash
   * as the previous one. A spent token presented again means a copy of it is in other hands, so the whole session is
   * revoked. A revoked or expired session, or an unknown token, is refused.
   * @param {string} refreshToken
   * @param {object | null} request
   * @returns {Promise<{ accessToken: string, refreshToken: string, expiresIn: number }>}
   */
  async function refreshAppSession(refreshToken, request) {
    const presented = String(refreshToken || "").trim();
    if (!presented) {
      throw createAuthError(AUTH_TEXTS.sessionRequired);
    }
    const tokenHash = sha256Base64url(presented);
    const payload = await backend.withTransaction(async (tx) => {
      const session = await tx.sessions.findByTokenHash(tokenHash);
      if (!session) {
        const reused = await tx.sessions.findByPreviousTokenHash(tokenHash);
        if (reused && !reused.revokedAt) {
          await tx.sessions.revoke(reused.id);
        }
        return null;
      }
      if (session.revokedAt || isExpiredIso(session.expiresAt) || !isAuthenticatingSession(session)) {
        return null;
      }
      const user = await tx.users.findById(session.userId);
      if (!user || user.disabled) {
        return null;
      }
      const nextRefreshToken = randomToken(36);
      // Another refresh with this token rotated the session first: a copy of it is in other hands, as for any reuse.
      if (!(await tx.sessions.rotateToken(session.id, { tokenHash: sha256Base64url(nextRefreshToken), previousTokenHash: tokenHash }))) {
        await tx.sessions.revoke(session.id);
        return null;
      }
      await noteSessionSeen(tx, session, request);
      return buildSessionPayload({ user, session, refreshToken: nextRefreshToken, secret: config.sessionSecret });
    });
    if (!payload) {
      throw createAuthError(AUTH_TEXTS.sessionRequired);
    }
    return appSessionTokens(payload);
  }

  /**
   * Ends the app session the refresh token belongs to (sign-out). An unknown token ends nothing.
   * @param {string} refreshToken
   */
  async function revokeAppSession(refreshToken) {
    const presented = String(refreshToken || "").trim();
    if (presented) {
      await backend.withTransaction(async (tx) => {
        const session = await tx.sessions.findByTokenHash(sha256Base64url(presented));
        if (session) {
          await tx.sessions.revoke(session.id);
        }
      });
    }
    return { ok: true };
  }

  async function signOutOtherSessions(request) {
    const authResult = await authenticateRequest(request);
    if (authResult.authenticated !== true) {
      throw createAuthError(AUTH_TEXTS.sessionRequired);
    }
    const cookies = safeRequestCookies(request);
    const refreshToken = String(cookies[REFRESH_TOKEN_COOKIE] || "").trim();
    const currentSession = refreshToken ? await resolveValidSessionByRefreshToken(refreshToken, request) : null;
    const count = await backend.withTransaction((tx) =>
      tx.sessions.revokeForUser(authResult.actor.providerUserId, {
        exceptSessionId: currentSession?.session?.id
      })
    );
    forgetRequestAuthentication(request);
    return {
      ok: true,
      revokedSessions: count
    };
  }

  /**
   * Hands one sign-in event to the application, once the request has answered, so neither the recorder's time nor
   * its failure reaches the person signing in: a sign-in (`signedIn`) or a refused one (`failed`, with its `reason`),
   * by `method`, of the account `userId` names ("" when the email names none) at `email`, from where the request came,
   * now. Called after the sign-in's transaction, so a sign-in that did not happen is never an event.
   * @param {"signedIn" | "failed"} type
   * @param {{ method: string, email: string, userId?: string, reason?: string, provider?: string }} subject
   * @param {object | null} request
   */
  /**
   * A server's one-off session for an enabled user: a session of `ttlSeconds` and its access-token cookie alone, which
   * expires with it. No refresh token is issued, so nothing renews it; ending it (endOneOffSession) revokes it at once.
   * @param {{ id: string, email: string }} user
   * @param {number} ttlSeconds
   * @returns {Promise<{ sessionId: string, cookies: Array<{ name: string, value: string, path: string, httpOnly: boolean,
   *   sameSite: string, secure: boolean, expires: number }> }>}
   */
  async function startOneOffSession(user, ttlSeconds) {
    const session = await backend.withTransaction((tx) => tx.sessions.create({
      id: createId("ses"),
      userId: user.id,
      // A hash of a token nobody holds: the session has no refresh token.
      tokenHash: sha256Base64url(randomToken(36)),
      purpose: ONE_OFF_SESSION_PURPOSE,
      expiresAt: isoFromNow(ttlSeconds),
      ip: "",
      userAgent: "",
      lastSeenAt: new Date().toISOString(),
      signInIp: "",
      signInUserAgent: ""
    }));
    const value = buildAccessToken({ user, session, secret: config.sessionSecret, ttlSeconds });
    const { path, httpOnly, sameSite, secure } = cookieOptions(config, ttlSeconds);
    return {
      sessionId: session.id,
      cookies: [{ name: ACCESS_TOKEN_COOKIE, value, path, httpOnly, sameSite, secure, expires: nowSeconds() + ttlSeconds }]
    };
  }

  /** Revokes a one-off session: its cookie signs nothing in from the next request on. @param {string} sessionId */
  async function endOneOffSession(sessionId) {
    await backend.withTransaction((tx) => tx.sessions.revoke(sessionId));
  }

  function recordSignInEvent(type, { email, userId = "", ...details }, request) {
    const event = { type, ...details, userId, email, ...requestClient(request), at: new Date().toISOString() };
    deliveries.send("the sign-in event", email, () => signInEvents(event));
  }

  return Object.freeze({
    createSessionForUser,
    recordSignInEvent,
    authenticateRequest,
    forgetRequestAuthentication,
    updateRequestActor,
    requireNormalSessionUserId,
    readRecoveryAccessToken,
    hasAccessTokenCookie,
    hasSessionCookie,
    writeSessionCookies,
    clearSessionCookies,
    refreshAppSession,
    revokeAppSession,
    startFrameSession,
    startOneOffSession,
    endOneOffSession,
    logout,
    signOutOtherSessions
  });
}

export { cookieOptions, createLocalSessions, createLoggedSignInEvents, safeRequestCookies };
