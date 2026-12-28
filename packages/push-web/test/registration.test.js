import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { createNativePushDevice, createWebPushDevice } from "../src/client/native/pushDevice.js";
import { routeNotificationTaps } from "../src/client/notificationRouting.js";
import { createPushRegistration } from "../src/client/pushRegistration.js";

/** A Storage the device keeps its registration in. */
function memoryStorage() {
  const values = new Map();
  return { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: (key) => values.delete(key) };
}

/** @capacitor/push-notifications as the bridge gives it: permission `state`, then `register` answers `token`. */
function fakePushNotifications({ state = "prompt", granted = "granted", token = "apns-token" } = {}) {
  const listeners = new Map();
  const calls = [];
  const plugin = {
    calls,
    listeners,
    async checkPermissions() { return { receive: state }; },
    async requestPermissions() { calls.push("requestPermissions"); return { receive: granted }; },
    async createChannel(channel) { calls.push(["createChannel", channel.id]); },
    async register() {
      calls.push("register");
      queueMicrotask(() => listeners.get("registration")?.forEach((listener) => listener({ value: token })));
    },
    async unregister() { calls.push("unregister"); },
    async addListener(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(listener);
      return { remove: async () => listeners.get(event).delete(listener) };
    }
  };
  return plugin;
}

const SETTINGS = { appId: "com.example.app", apnsEnvironment: "sandbox", channels: [{ id: "messages", name: "Messages", importance: 4 }] };

test("inside an iPhone app the device asks permission on enable, registers its APNs token and remembers it", async () => {
  const plugin = fakePushNotifications();
  const device = createNativePushDevice({ plugin, platform: "ios", settings: SETTINGS, storage: memoryStorage() });
  assert.equal(await device.current(), null);
  assert.deepEqual(await device.subscribe(""), { kind: "apns", token: "apns-token", appId: "com.example.app", environment: "sandbox" });
  assert.deepEqual(plugin.calls, ["requestPermissions", "register"]);
  assert.deepEqual(await device.current(), { kind: "apns", token: "apns-token" });
  await device.unsubscribe();
  assert.equal(await device.current(), null);
});

test("on Android the app's channels exist before its FCM token registers; a refusal says how to allow it", async () => {
  const plugin = fakePushNotifications({ state: "granted", token: "fcm-token" });
  const device = createNativePushDevice({ plugin, platform: "android", settings: SETTINGS, storage: memoryStorage() });
  assert.deepEqual(await device.subscribe(""), { kind: "fcm", token: "fcm-token", appId: "com.example.app" });
  assert.deepEqual(plugin.calls, [["createChannel", "messages"], "register"]);

  const refused = createNativePushDevice({ plugin: fakePushNotifications({ granted: "denied" }), platform: "ios", settings: SETTINGS, storage: memoryStorage() });
  await assert.rejects(refused.subscribe(""), { messageCode: "push.device.permissionDenied" });
  assert.equal(createNativePushDevice({ plugin: null, platform: "ios", settings: SETTINGS, storage: memoryStorage() }).available, false);
});

test("a tapped notification opens only the app's own page, then tells the app which button and what reply", async () => {
  const plugin = fakePushNotifications();
  const device = createNativePushDevice({ plugin, platform: "android", settings: SETTINGS, storage: memoryStorage() });
  const opened = [];
  const taps = [];
  const stop = routeNotificationTaps({ device, router: { push: (path) => opened.push(path) }, handlers: new Set([(tap) => taps.push(tap)]), logger: { warn() {} } });
  const tap = (event) => plugin.listeners.get("pushNotificationActionPerformed").forEach((listener) => listener(event));
  await Promise.resolve();
  tap({ actionId: "reply", inputValue: "On my way", notification: { data: { jskit: JSON.stringify({ url: "/chats/7", kind: "message" }) } } });
  tap({ actionId: "tap", notification: { data: { url: "//evil.example/x" } } });
  tap({ actionId: "tap", notification: { data: { url: "https://evil.example/x" } } });
  assert.deepEqual(opened, ["/chats/7"]);
  assert.deepEqual(taps[0], { url: "/chats/7", action: "reply", input: "On my way", data: { url: "/chats/7", kind: "message" } });
  assert.equal(taps[1].action, "");
  stop();
});

test("in a browser the device subscribes through JSKIT's service worker with the server's key, replacing an old key's subscription", async () => {
  const unsubscribed = [];
  const oldSubscription = { options: { applicationServerKey: new Uint8Array([9, 9]).buffer }, unsubscribe: async () => unsubscribed.push("old") };
  let subscribeOptions = null;
  const registration = {
    pushManager: {
      getSubscription: async () => oldSubscription,
      subscribe: async (options) => {
        subscribeOptions = options;
        return { toJSON: () => ({ endpoint: "https://fcm.googleapis.com/fcm/send/x", keys: { p256dh: "p", auth: "a" } }) };
      }
    }
  };
  const registered = [];
  const navigator = {
    serviceWorker: {
      ready: Promise.resolve(registration),
      register: async (path, options) => { registered.push([path, options.scope]); return registration; },
      getRegistration: async () => registration,
      addEventListener() {},
      removeEventListener() {},
      startMessages() {}
    }
  };
  globalThis.PushManager ??= class {};
  const device = createWebPushDevice({ navigator, notification: { permission: "default", requestPermission: async () => "granted" }, storage: memoryStorage(), serviceWorker: "/jskit-sw.js" });
  assert.equal(await device.permission(), "prompt");
  assert.deepEqual(await device.subscribe("AQID"), { kind: "webpush", token: "https://fcm.googleapis.com/fcm/send/x", p256dh: "p", auth: "a" });
  assert.deepEqual(registered, [["/jskit-sw.js", "/"]]);
  assert.deepEqual(unsubscribed, ["old"]);
  assert.deepEqual([...subscribeOptions.applicationServerKey], [1, 2, 3]);
  assert.equal(subscribeOptions.userVisibleOnly, true);
});

test("enable registers with the server; sign-out forgets this device on the server first, and a failure stops it", async (t) => {
  const plugin = fakePushNotifications({ state: "granted" });
  const device = createNativePushDevice({ plugin, platform: "ios", settings: SETTINGS, storage: memoryStorage() });
  const sent = [];
  let offline = false;
  const registration = createPushRegistration({
    device,
    label: "Ada's iPhone",
    request: async (path, options) => {
      if (offline) throw new Error("offline");
      sent.push([options.method, path, options.body]);
      return path === "/api/push" ? { publicKey: "" } : { ok: true };
    }
  });
  await registration.enable();
  assert.deepEqual(sent.at(-1), ["POST", "/api/push/devices", { kind: "apns", token: "apns-token", appId: "com.example.app", environment: "sandbox", label: "Ada's iPhone" }]);

  offline = true;
  await assert.rejects(registration.forgetAtSignOut(), /offline/u);
  assert.deepEqual(await device.current(), { kind: "apns", token: "apns-token" }, "nothing is dropped while the server still has it");
  offline = false;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  plugin.unregister = () => new Promise(() => {});
  const signingOut = registration.forgetAtSignOut();
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(3_000);
  await signingOut;
  assert.deepEqual(sent.at(-1), ["POST", "/api/push/devices/forget", { kind: "apns", token: "apns-token" }]);
  assert.equal(await device.current(), null);
});

test("a browser that subscribed before the app used push-web is found by its push manager subscription, and stored", async () => {
  const storage = memoryStorage();
  let subscription = { endpoint: "https://fcm.googleapis.com/fcm/send/earlier" };
  const navigator = {
    serviceWorker: {
      getRegistration: async (scope) => (scope === "/" ? { pushManager: { getSubscription: async () => subscription } } : undefined),
      addEventListener() {},
      removeEventListener() {},
      startMessages() {}
    }
  };
  globalThis.PushManager ??= class {};
  const device = createWebPushDevice({ navigator, notification: { permission: "granted" }, storage, serviceWorker: "/jskit-sw.js" });
  assert.deepEqual(await device.current(), { kind: "webpush", token: "https://fcm.googleapis.com/fcm/send/earlier" });
  subscription = null;
  assert.deepEqual(await device.current(), { kind: "webpush", token: "https://fcm.googleapis.com/fcm/send/earlier" }, "stored from then on");
  const none = createWebPushDevice({ navigator, notification: { permission: "granted" }, storage: memoryStorage(), serviceWorker: "/jskit-sw.js" });
  assert.equal(await none.current(), null, "no subscription and nothing stored is no device");
});

test("enable takes the app's own label for the device, and isCurrent tells which listed device is this one", async () => {
  const plugin = fakePushNotifications({ state: "granted" });
  const device = createNativePushDevice({ plugin, platform: "ios", settings: SETTINGS, storage: memoryStorage() });
  const sent = [];
  const registration = createPushRegistration({
    device,
    label: "iOS",
    request: async (path, options) => {
      sent.push([options.method, path, options.body]);
      return path === "/api/push" ? { publicKey: "" } : { ok: true };
    }
  });
  await registration.enable({ label: "Mercbot app on iPhone" });
  assert.equal(sent.at(-1)[2].label, "Mercbot app on iPhone");
  await registration.enable();
  assert.equal(sent.at(-1)[2].label, "iOS", "without one, the default stays");
  // push-core's hash: SHA-256 of "kind:token", hex.
  const { createHash } = await import("node:crypto");
  const hash = (kind, token) => createHash("sha256").update(`${kind}:${token}`).digest("hex");
  assert.equal(await registration.isCurrent({ kind: "apns", tokenHash: hash("apns", "apns-token") }), true);
  assert.equal(await registration.isCurrent({ kind: "apns", tokenHash: hash("apns", "another") }), false);
  assert.equal(await registration.isCurrent({ kind: "fcm", tokenHash: hash("fcm", "apns-token") }), false);
});

test("disable forgets this device on the server, then drops its subscription; with no device it sends nothing", async () => {
  const plugin = fakePushNotifications({ state: "granted" });
  const device = createNativePushDevice({ plugin, platform: "ios", settings: SETTINGS, storage: memoryStorage() });
  const sent = [];
  const registration = createPushRegistration({
    device,
    label: "",
    request: async (path, options) => {
      sent.push([options.method, path, options.body, [...plugin.calls]]);
      return path === "/api/push" ? { publicKey: "" } : { ok: true };
    }
  });
  await registration.enable();
  sent.length = 0;
  await registration.disable();
  assert.deepEqual(sent, [["POST", "/api/push/devices/forget", { kind: "apns", token: "apns-token" }, ["register"]]],
    "the server forgets it before the device unregisters");
  assert.equal(plugin.calls.at(-1), "unregister");
  assert.equal(await device.current(), null);

  await registration.disable();
  assert.deepEqual(sent.length, 1, "a device with nothing registered sends nothing");
  assert.equal(plugin.calls.filter((call) => call === "unregister").length, 2, "and still drops whatever the device holds");
});

test("a tap handler that throws is logged, and the handlers after it still get the tap", async () => {
  const plugin = fakePushNotifications();
  const device = createNativePushDevice({ plugin, platform: "android", settings: SETTINGS, storage: memoryStorage() });
  const warnings = [];
  const taps = [];
  const handlers = new Set([() => { throw new Error("The chat screen is gone."); }, (tap) => taps.push(tap.url)]);
  const stop = routeNotificationTaps({ device, router: { push() {} }, handlers, logger: { warn: (...args) => warnings.push(args) } });
  await Promise.resolve();
  plugin.listeners.get("pushNotificationActionPerformed").forEach((listener) => listener({ actionId: "tap", notification: { data: { url: "/chats/7" } } }));
  assert.deepEqual(taps, ["/chats/7"]);
  assert.deepEqual(warnings, [[{ error: "The chat screen is gone." }, "A notification tap handler failed."]]);
  stop();
});

test("the browser device refuses without the server's key, and when the person denies permission, before registering", async () => {
  const registered = [];
  const navigator = { serviceWorker: { register: async (path) => { registered.push(path); }, addEventListener() {}, removeEventListener() {}, startMessages() {} } };
  globalThis.PushManager ??= class {};
  let asked = 0;
  const device = (answer) => createWebPushDevice({ navigator, notification: { permission: "default", requestPermission: async () => { asked += 1; return answer; } }, storage: memoryStorage(), serviceWorker: "/jskit-sw.js" });
  await assert.rejects(device("granted").subscribe(""), { messageCode: "push.device.unavailable" });
  assert.equal(asked, 0, "no permission is asked without a key");
  await assert.rejects(device("denied").subscribe("AQID"), { messageCode: "push.device.permissionDenied" });
  assert.equal(asked, 1);
  assert.deepEqual(registered, [], "no worker is registered for a refusal");
});

test("inside an app, a registration error or no answer in 10 seconds is a registration failure, and the listeners go", async (t) => {
  const failing = fakePushNotifications({ state: "granted" });
  failing.register = async () => {
    failing.calls.push("register");
    queueMicrotask(() => failing.listeners.get("registrationError")?.forEach((listener) => listener({ error: "APNs refused" })));
  };
  const refused = createNativePushDevice({ plugin: failing, platform: "ios", settings: SETTINGS, storage: memoryStorage() });
  await assert.rejects(refused.subscribe(""), { messageCode: "push.device.registrationFailed" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([failing.listeners.get("registration").size, failing.listeners.get("registrationError").size], [0, 0]);
  assert.equal(await refused.current(), null, "nothing is remembered");

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const silent = fakePushNotifications({ state: "granted" });
  silent.register = async () => { silent.calls.push("register"); };
  const waiting = createNativePushDevice({ plugin: silent, platform: "android", settings: SETTINGS, storage: memoryStorage() });
  const subscribing = waiting.subscribe("");
  while (!silent.calls.includes("register")) await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(9_999);
  let settled = false;
  subscribing.catch(() => {}).finally(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, "still waiting just under 10 seconds");
  t.mock.timers.tick(1);
  await assert.rejects(subscribing, { messageCode: "push.device.registrationFailed" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([silent.listeners.get("registration").size, silent.listeners.get("registrationError").size], [0, 0]);
});

// PushClientProvider as the app loads it, with the app's HTTP client and sign-out steps as stand-ins: the real ones bring
// in the whole http-web and auth-web clients, their screens included, which Node cannot load.
const PROVIDER = new URL("../src/client/PushClientProvider.js", import.meta.url).href;
const PROVIDER_STUBS = Object.freeze({
  "@jskit-ai/http-web/client": "export const getHttpWebClient = () => globalThis.__pushClientTest.http;",
  "@jskit-ai/auth-web/client/runtime/useSignOut": "export const addSignOutStep = () => () => {};"
});
async function importPushClientProvider() {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === PROVIDER && Object.hasOwn(PROVIDER_STUBS, specifier)) {
        return { url: `data:text/javascript,${encodeURIComponent(PROVIDER_STUBS[specifier])}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    }
  });
  try {
    return await import(PROVIDER);
  } finally {
    hooks.deregister();
  }
}

// The site's own service worker only: config.push.serviceWorker naming another site's worker, a protocol-relative
// address, a query or a fragment is refused, and JSKIT's own is registered instead.
test("the push client registers the configured service worker only when it is a path on the site itself", async (t) => {
  const { createPushClient } = await importPushClientProvider();
  const names = ["navigator", "Notification", "localStorage", "PushManager", "__JSKIT_CLIENT_APP_CONFIG__", "__pushClientTest"];
  const saved = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  t.after(() => {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
  const registered = [];
  const registration = { pushManager: { getSubscription: async () => null, subscribe: async () => ({ toJSON: () => ({ endpoint: "https://push.example/x", keys: { p256dh: "p", auth: "a" } }) }) } };
  const set = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  set("navigator", { serviceWorker: { ready: Promise.resolve(registration), register: async (path) => { registered.push(path); return registration; }, addEventListener() {}, removeEventListener() {}, startMessages() {} } });
  set("Notification", { permission: "granted", requestPermission: async () => "granted" });
  set("localStorage", memoryStorage());
  set("PushManager", class {});
  set("__pushClientTest", { http: { request: async (path) => (path === "/api/push" ? { publicKey: "AQID" } : { ok: true }) } });

  const registers = async (serviceWorker) => {
    set("__JSKIT_CLIENT_APP_CONFIG__", { push: { serviceWorker } });
    registered.length = 0;
    await createPushClient({ mobile: null, router: { push() {} }, logger: { warn() {} } }).enable();
    return registered[0];
  };
  assert.equal(await registers("/app-sw.js"), "/app-sw.js", "the app's own worker");
  assert.equal(await registers("/workers/app-sw.js"), "/workers/app-sw.js");
  for (const foreign of ["https://evil.example/sw.js", "//evil.example/sw.js", "/sw.js?from=evil", "/sw.js#x", "sw.js", "/sw.php", undefined]) {
    assert.equal(await registers(foreign), "/jskit-sw.js", String(foreign));
  }
});
