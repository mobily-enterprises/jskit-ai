import { generateRequestDetails } from "web-push";
import { GONE, SENT, failed, throttled } from "./outcomes.js";

// The push services browsers subscribe with. The server POSTs to a subscription's endpoint, so it reaches only these,
// over HTTPS on the default port, with no credentials in the address: never a host the person chose.
const PUSH_SERVICE_HOSTS = Object.freeze([
  /^fcm\.googleapis\.com$/u,
  /^updates\.push\.services\.mozilla\.com$/u,
  /^(?:[a-z0-9-]+\.)*push\.apple\.com$/u,
  /^[a-z0-9-]+\.notify\.windows\.com$/u
]);

/**
 * Whether a web push endpoint is a known push service's, so the server may POST to it.
 * @param {string} endpoint
 */
function isPushServiceEndpoint(endpoint) {
  let url;
  try {
    url = new URL(String(endpoint || ""));
  } catch {
    return false;
  }
  return url.protocol === "https:" && url.port === "" && !url.username && !url.password &&
    PUSH_SERVICE_HOSTS.some((host) => host.test(url.hostname));
}

/**
 * Sends web push messages, encrypted for each subscription and signed with the server's VAPID key.
 * @param {object} options
 * @param {{ publicKey: string, privateKey: string, subject: string }} options.vapid
 * @param {typeof fetch} options.fetchImpl
 * @param {() => number} options.now
 */
function createWebPushSender({ vapid, fetchImpl, now }) {
  /**
   * @param {{ token: string, p256dh: string | null, auth: string | null }} device
   * @param {import("../types.js").PushMessage} message
   */
  async function send(device, message) {
    if (!isPushServiceEndpoint(device.token) || !device.p256dh || !device.auth) {
      return GONE;
    }
    const request = generateRequestDetails(
      { endpoint: device.token, keys: { p256dh: device.p256dh, auth: device.auth } },
      JSON.stringify(message),
      { vapidDetails: vapid, TTL: 24 * 60 * 60, urgency: "high", ...(message.group ? { topic: topicOf(message.group) } : {}) }
    );
    const response = await fetchImpl(request.endpoint, { method: request.method, headers: request.headers, body: request.body });
    if (response.ok) return SENT;
    if (response.status === 404 || response.status === 410) return GONE;
    if (response.status === 429 || response.status === 503) return throttled(response.headers.get("retry-after"), now());
    return failed(`web push answered ${response.status}`);
  }

  return Object.freeze({ send });
}

/** A web push Topic is at most 32 URL-safe characters; a newer message with the same topic replaces an undelivered one. */
function topicOf(group) {
  return String(group).replace(/[^A-Za-z0-9_-]/gu, "-").slice(0, 32);
}

export { createWebPushSender, isPushServiceEndpoint };
