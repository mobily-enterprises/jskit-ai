import { createApnsSender, createHttp2Transport } from "./senders/apns.js";
import { createFcmSender } from "./senders/fcm.js";
import { createWebPushSender } from "./senders/webPush.js";

// Each sender is on when all of its settings are set, off when none is; some but not all stops startup, naming the
// missing ones.
const SETTINGS = Object.freeze({
  webpush: Object.freeze(["PUSH_VAPID_PUBLIC_KEY", "PUSH_VAPID_PRIVATE_KEY", "PUSH_VAPID_SUBJECT"]),
  apns: Object.freeze(["PUSH_APNS_KEY", "PUSH_APNS_KEY_ID", "PUSH_APNS_TEAM_ID", "PUSH_APNS_TOPIC"]),
  fcm: Object.freeze(["PUSH_FCM_SERVICE_ACCOUNT"])
});

/**
 * The values of one sender's settings, or null when none is set.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} env
 * @param {keyof typeof SETTINGS} kind
 */
function settingsOf(env, kind) {
  const values = Object.fromEntries(SETTINGS[kind].map((name) => [name, String(env[name] ?? "").trim()]));
  const missing = SETTINGS[kind].filter((name) => !values[name]);
  if (missing.length === SETTINGS[kind].length) return null;
  if (missing.length > 0) {
    throw new Error(`Push notifications by ${kind} need ${missing.join(" and ")} too, or none of ${SETTINGS[kind].join(", ")}.`);
  }
  return values;
}

/**
 * The senders the server's settings turn on, and the VAPID public key browsers subscribe with.
 * @param {object} options
 * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} options.env
 * @param {typeof fetch} options.fetchImpl
 * @param {() => number} options.now
 */
function createPushSenders({ env, fetchImpl, now }) {
  const webpush = settingsOf(env, "webpush");
  const apns = settingsOf(env, "apns");
  const fcm = settingsOf(env, "fcm");
  let serviceAccount = null;
  if (fcm) {
    try {
      serviceAccount = JSON.parse(fcm.PUSH_FCM_SERVICE_ACCOUNT);
    } catch {
      throw new Error("PUSH_FCM_SERVICE_ACCOUNT must be the Firebase service account's JSON key.");
    }
  }
  const apnsTransport = apns ? createHttp2Transport() : null;
  return Object.freeze({
    vapidPublicKey: webpush ? webpush.PUSH_VAPID_PUBLIC_KEY : "",
    // Closes the APNs connections, as the server stops.
    close: () => apnsTransport?.close(),
    senders: Object.freeze({
      webpush: webpush
        ? createWebPushSender({
          vapid: { publicKey: webpush.PUSH_VAPID_PUBLIC_KEY, privateKey: webpush.PUSH_VAPID_PRIVATE_KEY, subject: webpush.PUSH_VAPID_SUBJECT },
          fetchImpl,
          now
        })
        : null,
      apns: apns
        ? createApnsSender({
          // A key pasted on one line keeps its line breaks as "\n".
          credentials: { key: apns.PUSH_APNS_KEY.replace(/\\n/gu, "\n"), keyId: apns.PUSH_APNS_KEY_ID, teamId: apns.PUSH_APNS_TEAM_ID, topic: apns.PUSH_APNS_TOPIC },
          transport: apnsTransport,
          now
        })
        : null,
      fcm: serviceAccount ? createFcmSender({ serviceAccount, fetchImpl, now }) : null
    })
  });
}

export { createPushSenders };
