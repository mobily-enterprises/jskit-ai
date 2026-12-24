import { sign } from "node:crypto";
import { GONE, SEND_TIMEOUT_MS, SENT, failed, failedAfterTimeout, throttled } from "./outcomes.js";

const MESSAGING_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";

/**
 * Sends to Google's FCM HTTP v1 API as the project's service account (its JSON key: `project_id`, `client_email`,
 * `private_key`, `token_uri`). The access token is fetched once and reused until a minute before it expires.
 * @param {object} options
 * @param {{ project_id: string, client_email: string, private_key: string, token_uri?: string }} options.serviceAccount
 * @param {typeof fetch} options.fetchImpl
 * @param {() => number} options.now
 * @param {number} [options.timeoutMs] How long Google may take to answer each request before the send fails.
 */
function createFcmSender({ serviceAccount, fetchImpl, now, timeoutMs = SEND_TIMEOUT_MS }) {
  const tokenUri = serviceAccount.token_uri || "https://oauth2.googleapis.com/token";
  let access = null;

  async function accessToken() {
    const at = now();
    if (access && access.expiresAt - 60_000 > at) return access.value;
    const issuedAt = Math.floor(at / 1000);
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
      iss: serviceAccount.client_email,
      scope: MESSAGING_SCOPE,
      aud: tokenUri,
      iat: issuedAt,
      exp: issuedAt + 3600
    })}`;
    const assertion = `${unsigned}.${sign("sha256", Buffer.from(unsigned), serviceAccount.private_key).toString("base64url")}`;
    const response = await fetchImpl(tokenUri, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!response.ok) throw new Error(`Google refused the FCM service account's token request (${response.status}).`);
    const answer = await response.json();
    access = { value: String(answer.access_token), expiresAt: at + Number(answer.expires_in || 3600) * 1000 };
    return access.value;
  }

  /**
   * @param {{ token: string }} device
   * @param {import("../types.js").PushMessage} message
   */
  function send(device, message) {
    return failedAfterTimeout("FCM", timeoutMs, async () => {
      const response = await fetchImpl(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(serviceAccount.project_id)}/messages:send`, {
        method: "POST",
        headers: { authorization: `Bearer ${await accessToken()}`, "content-type": "application/json" },
        body: JSON.stringify({ message: fcmMessage(device.token, message) }),
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (response.ok) return SENT;
      const status = await readStatus(response);
      if (response.status === 404 || status === "UNREGISTERED") return GONE;
      if (response.status === 429 || response.status === 503) return throttled(response.headers.get("retry-after"), now());
      if (response.status === 401) access = null;
      return failed(`FCM answered ${response.status}${status ? ` ${status}` : ""}`);
    });
  }

  return Object.freeze({ send });
}

/**
 * FCM's data values are strings, so everything beyond the notification travels as one JSON string under `jskit`.
 * @param {string} token
 * @param {import("../types.js").PushMessage} message
 */
function fcmMessage(token, message) {
  const { title, body, badge, group, category, channel, sound, ...data } = message;
  return {
    token,
    notification: body ? { title, body } : { title },
    data: { jskit: JSON.stringify(data) },
    android: {
      priority: "high",
      notification: {
        ...(channel ? { channel_id: channel } : {}),
        ...(group ? { tag: group } : {}),
        ...(category ? { click_action: category } : {}),
        ...(badge === undefined ? {} : { notification_count: badge }),
        ...(sound ? { sound } : {})
      }
    }
  };
}

async function readStatus(response) {
  try {
    const answer = await response.json();
    const details = Array.isArray(answer?.error?.details) ? answer.error.details : [];
    return String(details.find((detail) => detail?.errorCode)?.errorCode || answer?.error?.status || "");
  } catch {
    return "";
  }
}

export { createFcmSender };
