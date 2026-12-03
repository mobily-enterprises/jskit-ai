import { getHttpWebClient } from "./httpClient.js";
import { serverUrl } from "./serverUrl.js";

const SESSION_LINK_PATH = "/api/session/link";
const SESSION_FRAME_PATH = "/api/session/frame";

/**
 * A short-lived link to one of the server's paths that opens it as the signed-in person, for what cannot send the
 * page's credentials: an <img> or a download inside an app, a link opened in the system browser. auth-web's
 * POST /api/session/link signs it for this session (5 minutes, at most an hour); it opens that path only, and only
 * while the session lives.
 * @param {string} path A server path such as "/api/invoices/7/pdf".
 * @param {{ ttl?: number, request?: (path: string, options: object) => Promise<{ url: string }> }} [options] ttl in
 *   seconds.
 */
async function signedUrl(path, {
  ttl = 0,
  request = (linkPath, options) => getHttpWebClient().request(linkPath, options)
} = {}) {
  const body = ttl ? { path, ttlSeconds: ttl } : { path };
  const { url } = await request(SESSION_LINK_PATH, { method: "POST", body });
  return serverUrl(url);
}

/**
 * The address for a frame (an <iframe> in an app's screen) showing one of the server's pages: a signed link that
 * starts the frame's own session, with its own cookie on the server's site, then goes on to `path`.
 * @param {string} path A page's path on the server, such as "/reports/7".
 * @param {{ ttl?: number, request?: (path: string, options: object) => Promise<{ url: string }> }} [options]
 */
function frameUrl(path, options = {}) {
  return signedUrl(`${SESSION_FRAME_PATH}?to=${encodeURIComponent(path)}`, options);
}

export { frameUrl, signedUrl };
