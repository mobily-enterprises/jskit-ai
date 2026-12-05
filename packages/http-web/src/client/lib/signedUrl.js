import { getHttpWebClient } from "./httpClient.js";
import { serverUrl } from "./serverUrl.js";

const SESSION_LINK_PATH = "/api/session/link";
const SESSION_LINKS_PATH = "/api/session/links";
// The most paths auth-web's POST /api/session/links signs in one request.
const SESSION_LINKS_MAX_PATHS = 100;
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
 * signedUrl for many paths at once, as a screen showing many pictures needs them: one request per 100 paths
 * (POST /api/session/links), each path signed as signedUrl signs its one.
 * @param {Iterable<string>} paths Server paths; each is signed once.
 * @param {{ ttl?: number, request?: (path: string, options: object) => Promise<{ urls: Record<string, string> }> }} [options]
 * @returns {Promise<Map<string, string>>} Each path's link.
 */
async function signedUrls(paths, {
  ttl = 0,
  request = (linkPath, options) => getHttpWebClient().request(linkPath, options)
} = {}) {
  const unique = [...new Set(paths)];
  const links = new Map();
  for (let start = 0; start < unique.length; start += SESSION_LINKS_MAX_PATHS) {
    const batch = unique.slice(start, start + SESSION_LINKS_MAX_PATHS);
    const { urls } = await request(SESSION_LINKS_PATH, { method: "POST", body: ttl ? { paths: batch, ttlSeconds: ttl } : { paths: batch } });
    for (const path of batch) links.set(path, serverUrl(urls[path]));
  }
  return links;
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

export { frameUrl, signedUrl, signedUrls };
