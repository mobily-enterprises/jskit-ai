import { createHmac, timingSafeEqual } from "node:crypto";

// A link to one of the server's own paths that opens it as the person who asked for it, for a few minutes: for an
// image, a download or a frame, which carry neither an app's token nor, across sites, a cookie. It is signed with
// HMAC-SHA256 over the path and its query, the session that asked and its user, and the expiry, so changing any of them breaks it,
// and it signs in through that session, so ending the session ends its links.

const DEFAULT_TTL_SECONDS = 5 * 60;
const MAX_TTL_SECONDS = 60 * 60;
const LINK_PARAM = "jskit_link";

/** @param {{ secret: string, now?: () => number }} options */
function createSignedLinks({ secret, now = () => Date.now() }) {
  function signature(payload) {
    return createHmac("sha256", secret).update(payload).digest("base64url");
  }

  /**
   * The link to `path` (a server path, with or without a query), opening it for this session and user.
   * @param {{ path: string, sessionId: string, userId: string, ttlSeconds?: number }} link
   */
  function sign({ path, sessionId, userId, ttlSeconds = DEFAULT_TTL_SECONDS }) {
    const text = String(path || "");
    if (!text.startsWith("/") || text.startsWith("//")) {
      throw new TypeError(`A signed link is for a server path starting with "/", not ${JSON.stringify(text)}.`);
    }
    const ttl = Math.min(Math.max(1, Math.floor(Number(ttlSeconds) || DEFAULT_TTL_SECONDS)), MAX_TTL_SECONDS);
    const payload = Buffer.from(JSON.stringify({ p: text, s: sessionId, u: userId, e: Math.floor(now() / 1000) + ttl })).toString("base64url");
    return `${text}${text.includes("?") ? "&" : "?"}${LINK_PARAM}=${payload}.${signature(payload)}`;
  }

  /**
   * The session and user a link opens `pathname` for, or null when it is for another path, changed or expired.
   * @param {string} token
   * @param {string} pathname
   */
  /**
   * The link's session and user when its token is valid for this target (the request's path and query, without the link's
   * own parameter), else null.
   */
  function verify(token, target) {
    const [payload, given] = String(token || "").split(".");
    if (!payload || !given) return null;
    const expected = Buffer.from(signature(payload));
    const presented = Buffer.from(given);
    if (expected.length !== presented.length || !timingSafeEqual(expected, presented)) return null;
    let claims;
    try {
      claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    } catch {
      return null;
    }
    if (claims.p !== target || !(claims.e > Math.floor(now() / 1000)) || !claims.s || !claims.u) return null;
    return { sessionId: String(claims.s), userId: String(claims.u) };
  }

  return Object.freeze({
    sign,
    verify
  });
}

export { LINK_PARAM, createSignedLinks };
