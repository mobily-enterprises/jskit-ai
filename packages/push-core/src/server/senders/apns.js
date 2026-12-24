import { connect, constants } from "node:http2";
import { sign } from "node:crypto";
import { GONE, SEND_TIMEOUT_MS, SENT, failed, failedAfterTimeout, throttled } from "./outcomes.js";

const HOSTS = Object.freeze({
  production: "https://api.push.apple.com",
  sandbox: "https://api.sandbox.push.apple.com"
});
// Apple refuses a provider token older than an hour and one renewed more often than every 20 minutes.
const TOKEN_LIFETIME_MS = 50 * 60 * 1000;
// Answers that mean the token is no longer this app's device.
const GONE_REASONS = Object.freeze(["BadDeviceToken", "DeviceTokenNotForTopic", "Unregistered"]);

/**
 * Sends over HTTP/2, one session per host kept open between sends. A request with no full answer within `timeoutMs`
 * is cancelled and rejects with an error named TimeoutError.
 * @param {{ timeoutMs?: number }} [options]
 * @returns {{ request: (origin: string, headers: Record<string, string>, body: string) => Promise<{ status: number, headers: Record<string, string>, body: string }>, close: () => void }}
 */
function createHttp2Transport({ timeoutMs = SEND_TIMEOUT_MS } = {}) {
  const sessions = new Map();

  function sessionFor(origin) {
    const open = sessions.get(origin);
    if (open && !open.closed && !open.destroyed) return open;
    const session = connect(origin);
    session.on("error", () => sessions.delete(origin));
    session.on("close", () => sessions.delete(origin));
    sessions.set(origin, session);
    return session;
  }

  function request(origin, headers, body) {
    return new Promise((resolve, reject) => {
      const stream = sessionFor(origin).request(headers);
      let status = 0;
      let answerHeaders = {};
      let text = "";
      stream.setEncoding("utf8");
      stream.on("response", (received) => {
        status = Number(received[":status"]);
        answerHeaders = received;
      });
      stream.on("data", (chunk) => {
        text += chunk;
      });
      const timer = setTimeout(() => {
        stream.close(constants.NGHTTP2_CANCEL);
        reject(Object.assign(new Error(`APNs did not answer within ${timeoutMs} ms`), { name: "TimeoutError" }));
      }, timeoutMs);
      stream.on("end", () => {
        clearTimeout(timer);
        resolve({ status, headers: answerHeaders, body: text });
      });
      stream.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      stream.end(body);
    });
  }

  function close() {
    for (const session of sessions.values()) session.close();
    sessions.clear();
  }

  return Object.freeze({ request, close });
}

/**
 * Sends to Apple's APNs with token authentication: a `.p8` key, its key id, the team id and the app's bundle id as
 * topic. A sandbox device token goes to Apple's sandbox host.
 * @param {object} options
 * @param {{ key: string, keyId: string, teamId: string, topic: string }} options.credentials
 * @param {ReturnType<typeof createHttp2Transport>} options.transport
 * @param {() => number} options.now
 * @param {number} [options.timeoutMs] The transport's time limit, named in the reason a timed-out send fails with.
 */
function createApnsSender({ credentials, transport, now, timeoutMs = SEND_TIMEOUT_MS }) {
  let providerToken = null;

  function bearer() {
    const at = now();
    if (providerToken && at - providerToken.issuedAt < TOKEN_LIFETIME_MS) return providerToken.value;
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const unsigned = `${encode({ alg: "ES256", kid: credentials.keyId })}.${encode({ iss: credentials.teamId, iat: Math.floor(at / 1000) })}`;
    const signature = sign("sha256", Buffer.from(unsigned), { key: credentials.key, dsaEncoding: "ieee-p1363" });
    providerToken = { issuedAt: at, value: `${unsigned}.${signature.toString("base64url")}` };
    return providerToken.value;
  }

  /**
   * @param {{ token: string, appId: string | null, environment: string | null }} device
   * @param {import("../types.js").PushMessage} message
   */
  function send(device, message) {
    return failedAfterTimeout("APNs", timeoutMs, () => sendAlert(device, message));
  }

  async function sendAlert(device, message) {
    const answer = await transport.request(HOSTS[device.environment === "sandbox" ? "sandbox" : "production"], {
      ":method": "POST",
      ":path": `/3/device/${encodeURIComponent(device.token)}`,
      authorization: `bearer ${bearer()}`,
      "apns-topic": device.appId || credentials.topic,
      "apns-push-type": "alert",
      "apns-priority": "10",
      ...(message.group ? { "apns-collapse-id": String(message.group).slice(0, 64) } : {})
    }, JSON.stringify(apnsPayload(message)));
    if (answer.status === 200) return SENT;
    const reason = readReason(answer.body);
    if (answer.status === 410 || GONE_REASONS.includes(reason)) return GONE;
    // 503 is Apple's ServiceUnavailable or Shutdown: the service, not the device, so it waits as a 429 does.
    if (answer.status === 429 || answer.status === 503) return throttled(answer.headers["retry-after"], now());
    if (reason === "ExpiredProviderToken") providerToken = null;
    return failed(`APNs answered ${answer.status}${reason ? ` ${reason}` : ""}`);
  }

  /**
   * Updates or ends a Live Activity through its ActivityKit push token (push type `liveactivity`, topic
   * `<bundle id>.push-type.liveactivity`). Its content state is `{ data }`, the shape the app's Live Activity reads.
   * @param {{ token: string, environment: string }} activity
   * @param {{ event: "update" | "end", data: Record<string, unknown>, alert?: { title: string, body: string }, staleAt?: number, dismissAt?: number }} change
   */
  function sendLiveActivity(activity, change) {
    return failedAfterTimeout("APNs", timeoutMs, () => sendActivityChange(activity, change));
  }

  async function sendActivityChange(activity, change) {
    const seconds = (value) => Math.floor(value / 1000);
    const answer = await transport.request(HOSTS[activity.environment === "sandbox" ? "sandbox" : "production"], {
      ":method": "POST",
      ":path": `/3/device/${encodeURIComponent(activity.token)}`,
      authorization: `bearer ${bearer()}`,
      "apns-topic": `${credentials.topic}.push-type.liveactivity`,
      "apns-push-type": "liveactivity",
      "apns-priority": "10"
    }, JSON.stringify({
      aps: {
        timestamp: seconds(now()),
        event: change.event,
        "content-state": { data: change.data },
        ...(change.alert ? { alert: change.alert } : {}),
        ...(change.staleAt ? { "stale-date": seconds(change.staleAt) } : {}),
        ...(change.event === "end" && change.dismissAt ? { "dismissal-date": seconds(change.dismissAt) } : {})
      }
    }));
    if (answer.status === 200) return SENT;
    const reason = readReason(answer.body);
    if (answer.status === 410 || GONE_REASONS.includes(reason)) return GONE;
    // 503 is Apple's ServiceUnavailable or Shutdown: the service, not the device, so it waits as a 429 does.
    if (answer.status === 429 || answer.status === 503) return throttled(answer.headers["retry-after"], now());
    if (reason === "ExpiredProviderToken") providerToken = null;
    return failed(`APNs answered ${answer.status}${reason ? ` ${reason}` : ""}`);
  }

  return Object.freeze({ send, sendLiveActivity });
}

/** @param {import("../types.js").PushMessage} message */
function apnsPayload(message) {
  const { title, body, badge, group, category, sound, ...data } = message;
  return {
    aps: {
      alert: body ? { title, body } : { title },
      sound: sound || "default",
      ...(badge === undefined ? {} : { badge }),
      ...(group ? { "thread-id": group } : {}),
      ...(category ? { category } : {})
    },
    ...data
  };
}

function readReason(body) {
  try {
    return String(JSON.parse(body || "{}").reason || "");
  } catch {
    return "";
  }
}

export { createApnsSender, createHttp2Transport };
