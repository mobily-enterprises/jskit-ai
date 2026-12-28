import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const PASSWORD = "correct horse battery staple";
// A frame's session is refused when its request did not come by a signed link, or its link's session has ended.
const FRAME_LINK_INVALID = Object.freeze({ status: 401, code: "auth.local.frame.linkInvalid", message: "This link has expired or is not valid." });

/**
 * An app's request as Fastify gives it once auth-core has read it as an app's: no cookies, its access token (if any)
 * in the Authorization header, and `authCredentials: "app"`.
 * @param {string} [accessToken]
 */
function appRequest(accessToken = "") {
  return {
    ip: "203.0.113.9",
    headers: { "user-agent": "ExampleApp/1.0", ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}) },
    cookies: {},
    authCredentials: "app"
  };
}

/** A signed link's request, as auth-core gives it once it has checked the link. */
function linkRequest(linkedSession) {
  return { ip: "203.0.113.9", headers: {}, cookies: {}, authCredentials: "link", linkedSession };
}

/** A reply that records cookies, with its request, as Fastify's has. */
function recordingReply(request) {
  const cookies = [];
  return { request, cookies, setCookie: (name) => cookies.push(name), clearCookie: (name) => cookies.push(`-${name}`) };
}

/**
 * App sessions against any backend: a sign-in from an app answers tokens instead of cookies; the access token signs
 * the app's requests in from the Authorization header alone; the refresh token rotates on every use, and a spent one
 * presented again revokes the whole session; sign-out revokes it.
 * @param {object} fixtures
 * @param {import("@jskit-ai/auth-core/server/types").AuthService} fixtures.service
 */
async function exerciseAppSessions({ service }) {
  await service.register({ email: "app@example.com", password: PASSWORD, displayName: "App" }, null);

  const signInRequest = appRequest();
  const signIn = await service.login({ email: "app@example.com", password: PASSWORD }, signInRequest);
  const signInReply = recordingReply(signInRequest);
  service.writeSessionCookies(signInReply, signIn.session);
  assert.deepEqual(signInReply.cookies, [], "an app's sign-in sets no cookie");
  const first = signInRequest.appSession;
  assert.ok(first.accessToken && first.refreshToken && first.expiresIn > 0, "the tokens go in the answer's body");

  const signedIn = await service.authenticateRequest(appRequest(first.accessToken));
  assert.equal(signedIn.authenticated, true);
  assert.equal(signedIn.credentials, "app");
  // A signed link (auth-core checked its signature) signs in through the session that asked for it, for its user only.
  const linked = { sessionId: signedIn.sessionId, userId: String(signedIn.actor.id) };
  const viaLink = await service.authenticateRequest(linkRequest(linked));
  assert.equal(viaLink.authenticated, true);
  assert.equal(viaLink.credentials, "link");
  assert.equal((await service.authenticateRequest(linkRequest({ ...linked, userId: "someone-else" }))).authenticated, false);
  assert.equal((await service.authenticateRequest(linkRequest({ ...linked, sessionId: "unknown" }))).authenticated, false);
  // A frame's signed link starts the frame's own session for that user; a request that did not come by a link starts
  // none.
  const { session: frameSession } = await service.startFrameSession(linkRequest(linked));
  assert.equal(frameSession.purpose, "frame");
  assert.ok(frameSession.refresh_token && frameSession.access_token);
  await assert.rejects(service.startFrameSession({ ...linkRequest(linked), authCredentials: "cookies" }), FRAME_LINK_INVALID);
  assert.equal((await service.authenticateRequest(appRequest())).authenticated, false, "no token, no session");
  assert.equal((await service.authenticateRequest(appRequest("not-a-token"))).authenticated, false);
  assert.equal((await service.authenticateRequest({ headers: {}, cookies: {}, authCredentials: "app" })).authenticated, false);

  const second = await service.refreshAppSession(first.refreshToken, appRequest());
  assert.notEqual(second.refreshToken, first.refreshToken, "the refresh token rotates");
  assert.equal((await service.authenticateRequest(appRequest(second.accessToken))).authenticated, true);

  // The first refresh token is spent: presented again, a copy is in other hands, so the session ends for everyone.
  await assert.rejects(service.refreshAppSession(first.refreshToken, appRequest()), { status: 401 });
  await assert.rejects(service.refreshAppSession(second.refreshToken, appRequest()), { status: 401 });
  assert.equal((await service.authenticateRequest(appRequest(second.accessToken))).authenticated, false, "reuse revoked the session");
  assert.equal((await service.authenticateRequest(linkRequest(linked))).authenticated, false, "a link dies with its session");
  await assert.rejects(service.startFrameSession(linkRequest(linked)), FRAME_LINK_INVALID, "and starts no frame");
  await assert.rejects(service.refreshAppSession("", appRequest()), { status: 401 });
  await assert.rejects(service.refreshAppSession("unknown-token", appRequest()), { status: 401 });

  // A fresh session, signed out: its refresh token no longer works, nor its access token.
  const againRequest = appRequest();
  const again = await service.login({ email: "app@example.com", password: PASSWORD }, againRequest);
  service.writeSessionCookies(recordingReply(againRequest), again.session);
  const tokens = againRequest.appSession;
  assert.deepEqual(await service.revokeAppSession(tokens.refreshToken), { ok: true });
  assert.equal((await service.authenticateRequest(appRequest(tokens.accessToken))).authenticated, false);
  await assert.rejects(service.refreshAppSession(tokens.refreshToken, appRequest()), { status: 401 });
  assert.deepEqual(await service.revokeAppSession("unknown-token"), { ok: true }, "an unknown token ends nothing");

  // A browser's sign-in is unchanged: cookies, and an app's access token does not sign a cookie request in.
  const browserReply = recordingReply({ headers: {}, cookies: {} });
  const browser = await service.login({ email: "app@example.com", password: PASSWORD }, null);
  service.writeSessionCookies(browserReply, browser.session);
  assert.deepEqual(browserReply.cookies, ["jskit_local_access_token", "jskit_local_refresh_token"], "a browser's sign-in still sets its cookies");
  const viaCookies = await service.authenticateRequest({ headers: { authorization: `Bearer ${browser.session.access_token}` }, cookies: {} });
  assert.equal(viaCookies.authenticated, false, "a token in a header never signs a cookie request in");
}

/**
 * Two refreshes with one refresh token, racing: the other request rotates the session between this one's read and its
 * write, as two servers' transactions on MySQL or PostgreSQL can. Only one may win; the loser holds a copy of a spent
 * token, so it is refused and the session ends, as for any reuse.
 * @param {object} fixtures
 * @param {object} fixtures.backend The backend under test.
 * @param {(backend: object) => import("@jskit-ai/auth-core/server/types").AuthService} fixtures.createService
 */
async function exerciseRefreshRace({ backend, createService }) {
  const hash = (token) => createHash("sha256").update(String(token)).digest("base64url");
  let racer = null;
  // The backend with one interleaving: before this request's rotation, the racer's rotation commits.
  const racing = {
    ...backend,
    withTransaction: (work) => backend.withTransaction((tx) => work(!racer ? tx : {
      ...tx,
      sessions: {
        ...tx.sessions,
        async rotateToken(sessionId, change) {
          const other = racer;
          racer = null;
          await tx.sessions.rotateToken(sessionId, { tokenHash: hash(other), previousTokenHash: change.previousTokenHash });
          return tx.sessions.rotateToken(sessionId, change);
        }
      }
    }))
  };
  const service = createService(racing);
  await service.register({ email: "race@example.com", password: PASSWORD, displayName: "Race" }, null);
  const request = appRequest();
  const signIn = await service.login({ email: "race@example.com", password: PASSWORD }, request);
  service.writeSessionCookies(recordingReply(request), signIn.session);
  const { refreshToken, accessToken } = request.appSession;

  racer = "the-other-request's-token";
  await assert.rejects(service.refreshAppSession(refreshToken, appRequest()), { status: 401 }, "the request that lost the race is refused");
  assert.equal(racer, null, "the race ran");
  assert.equal((await service.authenticateRequest(appRequest(accessToken))).authenticated, false, "and the session ended");
  await assert.rejects(service.refreshAppSession("the-other-request's-token", appRequest()), { status: 401 });
}

export { appRequest, exerciseAppSessions, exerciseRefreshRace };
