import { GONE, SEND_TIMEOUT_MS, SENT, failed, failedAfterTimeout, throttled } from "./outcomes.js";
import { isPushServiceEndpoint } from "./pushServiceEndpoint.js";

// web-push, loaded at the first send: loading it as the server starts cost every start 110–130 ms, sent or not.
let webPush = null;

/**
 * Sends web push messages, encrypted for each subscription and signed with the server's VAPID key.
 * @param {object} options
 * @param {{ publicKey: string, privateKey: string, subject: string }} options.vapid
 * @param {typeof fetch} options.fetchImpl
 * @param {() => number} options.now
 * @param {number} [options.timeoutMs] How long the push service may take to answer before the send fails.
 */
function createWebPushSender({ vapid, fetchImpl, now, timeoutMs = SEND_TIMEOUT_MS }) {
  /**
   * @param {{ token: string, p256dh: string | null, auth: string | null }} device
   * @param {import("../types.js").PushMessage} message
   */
  async function send(device, message) {
    if (!isPushServiceEndpoint(device.token) || !device.p256dh || !device.auth) {
      return GONE;
    }
    webPush ??= import("web-push");
    const { generateRequestDetails } = await webPush;
    const request = generateRequestDetails(
      { endpoint: device.token, keys: { p256dh: device.p256dh, auth: device.auth } },
      JSON.stringify(message),
      { vapidDetails: vapid, TTL: 24 * 60 * 60, urgency: "high", ...(message.group ? { topic: topicOf(message.group) } : {}) }
    );
    return failedAfterTimeout("web push", timeoutMs, async () => {
      const response = await fetchImpl(request.endpoint, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (response.ok) return SENT;
      if (response.status === 404 || response.status === 410) return GONE;
      if (response.status === 429 || response.status === 503) return throttled(response.headers.get("retry-after"), now());
      return failed(`web push answered ${response.status}`);
    });
  }

  return Object.freeze({ send });
}

/** A web push Topic is at most 32 URL-safe characters; a newer message with the same topic replaces an undelivered one. */
function topicOf(group) {
  return String(group).replace(/[^A-Za-z0-9_-]/gu, "-").slice(0, 32);
}

export { createWebPushSender };
