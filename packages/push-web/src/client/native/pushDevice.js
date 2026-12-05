import { createTextError } from "../i18n.js";

// The `push.device` interface: how this device receives notifications. Inside an app it is
// @capacitor/push-notifications, which JSKIT reaches through Capacitor's bridge as "PushNotifications" (an APNs token
// on iOS, an FCM token on Android); on the web it is JSKIT's own service worker and the browser's push manager. Both
// ask permission only when `subscribe` is called, which the person's own action does.

const PUSH_NOTIFICATIONS = "PushNotifications";
const REGISTRATION_TIMEOUT_MS = 10_000;
const STORED_DEVICE_KEY = "jskit:push-device";

/**
 * @typedef {object} PushDevice
 * @property {boolean} available Whether this device can receive notifications at all.
 * @property {() => Promise<"granted" | "denied" | "prompt">} permission
 * @property {(publicKey: string) => Promise<import("../types.js").PushDeviceRegistration>} subscribe Asks permission
 *   when needed, then answers what the server registers.
 * @property {() => Promise<{ kind: string, token: string } | null>} current What this device registered, or null.
 * @property {() => Promise<void>} unsubscribe
 * @property {(handler: (tap: import("../types.js").PushTap) => void) => () => void} onTap
 */

/** @type {PushDevice} */
const NO_PUSH_DEVICE = Object.freeze({
  available: false,
  permission: async () => "denied",
  subscribe: async () => {
    throw createTextError("jskit.push.device.unavailable");
  },
  current: async () => null,
  unsubscribe: async () => {},
  onTap: () => () => {}
});

/**
 * A storage of the one device registration this page knows, so sign-out can forget it.
 * @param {Storage | undefined} storage
 */
function storedDevice(storage) {
  return Object.freeze({
    read() {
      try {
        return JSON.parse(storage?.getItem(STORED_DEVICE_KEY) || "null");
      } catch {
        return null;
      }
    },
    write(device) {
      storage?.setItem(STORED_DEVICE_KEY, JSON.stringify(device));
    },
    clear() {
      storage?.removeItem(STORED_DEVICE_KEY);
    }
  });
}

/**
 * The app's device, over @capacitor/push-notifications.
 * @param {object} options
 * @param {import("../types.js").PushNotificationsPlugin | null} options.plugin null when the app has not installed it.
 * @param {"ios" | "android"} options.platform
 * @param {{ appId: string, apnsEnvironment: "sandbox" | "production", channels: ReadonlyArray<object> }} options.settings
 * @param {Storage | undefined} options.storage
 */
function createNativePushDevice({ plugin, platform, settings, storage }) {
  if (plugin === null) return NO_PUSH_DEVICE;
  const stored = storedDevice(storage);

  async function permission() {
    return (await plugin.checkPermissions()).receive;
  }

  function nextToken() {
    return new Promise((resolve, reject) => {
      const handles = [];
      const release = () => handles.forEach((handle) => handle.then((listener) => listener.remove()));
      const timer = setTimeout(() => {
        release();
        reject(createTextError("jskit.push.device.registrationFailed"));
      }, REGISTRATION_TIMEOUT_MS);
      handles.push(Promise.resolve(plugin.addListener("registration", ({ value }) => {
        clearTimeout(timer);
        release();
        resolve(String(value));
      })));
      handles.push(Promise.resolve(plugin.addListener("registrationError", () => {
        clearTimeout(timer);
        release();
        reject(createTextError("jskit.push.device.registrationFailed"));
      })));
    });
  }

  async function subscribe() {
    let state = await permission();
    if (state === "prompt" || state === "prompt-with-rationale") state = (await plugin.requestPermissions()).receive;
    if (state !== "granted") throw createTextError("jskit.push.device.permissionDenied");
    if (platform === "android") {
      for (const channel of settings.channels) await plugin.createChannel(channel);
    }
    const token = nextToken();
    await plugin.register();
    const registration = platform === "ios"
      ? { kind: "apns", token: await token, appId: settings.appId, environment: settings.apnsEnvironment }
      : { kind: "fcm", token: await token, appId: settings.appId };
    stored.write({ kind: registration.kind, token: registration.token });
    return registration;
  }

  async function unsubscribe() {
    stored.clear();
    await plugin.unregister();
  }

  function onTap(handler) {
    const listener = Promise.resolve(plugin.addListener("pushNotificationActionPerformed", ({ actionId, inputValue, notification }) => {
      const data = parseData(notification?.data);
      handler({ url: String(data.url || ""), action: actionId === "tap" ? "" : String(actionId || ""), input: String(inputValue || ""), data });
    }));
    return () => {
      void listener.then((handle) => handle.remove());
    };
  }

  async function current() {
    return stored.read();
  }

  return Object.freeze({
    available: true,
    permission,
    subscribe,
    current,
    unsubscribe,
    onTap
  });
}

/** FCM's data arrives as strings, with JSKIT's fields in one JSON string under `jskit`; APNs's as the payload itself. */
function parseData(data) {
  if (!data || typeof data !== "object") return {};
  if (typeof data.jskit === "string") {
    try {
      return { ...JSON.parse(data.jskit) };
    } catch {
      return {};
    }
  }
  return { ...data };
}

/** A VAPID public key, base64url, as the bytes the push manager takes. */
function keyBytes(publicKey) {
  const base64 = publicKey.replace(/-/gu, "+").replace(/_/gu, "/").padEnd(Math.ceil(publicKey.length / 4) * 4, "=");
  return Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
}

function sameBytes(left, right) {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

/**
 * The browser's device, over JSKIT's service worker (`/jskit-sw.js`) and the push manager.
 * @param {object} options
 * @param {Navigator | undefined} options.navigator
 * @param {typeof Notification | undefined} options.notification
 * @param {Storage | undefined} options.storage
 * @param {string} options.serviceWorker The worker registered at the site's root: JSKIT's `/jskit-sw.js`, or the app's
 *   own worker, which loads JSKIT's first with `importScripts("/jskit-sw.js")`.
 */
function createWebPushDevice({ navigator, notification, storage, serviceWorker }) {
  if (!navigator?.serviceWorker || !notification || typeof globalThis.PushManager === "undefined") return NO_PUSH_DEVICE;
  const stored = storedDevice(storage);

  async function permission() {
    return notification.permission === "default" ? "prompt" : notification.permission;
  }

  async function subscribe(publicKey) {
    if (!publicKey) throw createTextError("jskit.push.device.unavailable");
    if ((await notification.requestPermission()) !== "granted") throw createTextError("jskit.push.device.permissionDenied");
    const registration = await navigator.serviceWorker.register(serviceWorker, { scope: "/" });
    await navigator.serviceWorker.ready;
    const key = keyBytes(publicKey);
    const existing = await registration.pushManager.getSubscription();
    // A subscription made with another key (the server's key changed) is replaced, never reused.
    const sameKey = Boolean(existing) && sameBytes(new Uint8Array(existing.options.applicationServerKey), key);
    if (existing && !sameKey) await existing.unsubscribe();
    const subscription = sameKey ? existing : await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    const { endpoint, keys } = subscription.toJSON();
    stored.write({ kind: "webpush", token: endpoint });
    return { kind: "webpush", token: endpoint, p256dh: keys.p256dh, auth: keys.auth };
  }

  async function unsubscribe() {
    stored.clear();
    const registration = await navigator.serviceWorker.getRegistration("/");
    await (await registration?.pushManager.getSubscription())?.unsubscribe();
  }

  function onTap(handler) {
    const taken = new Set();
    const listen = (event) => {
      if (event.data?.type !== "jskit-push-tap") return;
      // The worker posts the tap again until this answer, and opens the tap's page itself when no page answers: each
      // post is answered, and the tap taken once.
      event.ports[0]?.postMessage("taken");
      const id = String(event.data.id || "");
      if (taken.has(id)) return;
      taken.add(id);
      handler({ url: String(event.data.url || ""), action: String(event.data.action || ""), input: "", data: event.data.data || {} });
    };
    navigator.serviceWorker.addEventListener("message", listen);
    // The worker's messages wait until the page starts them, which the browser does itself only once the page has
    // loaded: a client started sooner starts them here, now that it listens.
    navigator.serviceWorker.startMessages();
    return () => navigator.serviceWorker.removeEventListener("message", listen);
  }

  /**
   * This browser's registration: the one stored when it subscribed, or, for a browser that subscribed before the app
   * used push-web (nothing stored), the push manager's subscription at the site's root, stored from then on.
   */
  async function current() {
    const known = stored.read();
    if (known) return known;
    const registration = await navigator.serviceWorker.getRegistration("/");
    const subscription = await registration?.pushManager.getSubscription();
    if (!subscription) return null;
    const found = { kind: "webpush", token: subscription.endpoint };
    stored.write(found);
    return found;
  }

  return Object.freeze({
    available: true,
    permission,
    subscribe,
    current,
    unsubscribe,
    onTap
  });
}

export { NO_PUSH_DEVICE, PUSH_NOTIFICATIONS, createNativePushDevice, createWebPushDevice };
