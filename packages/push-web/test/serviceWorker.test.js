import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

// push-web's service worker run as a browser runs it, in a context of its own whose `self` is a stand-in worker: what a
// push shows, with the app's icon and badge images, and the count the app's icon shows.
const SOURCE = readFileSync(new URL("../src/client/serviceWorker/jskit-sw.js", import.meta.url), "utf8");

function worker({ settings, appBadge = true, windows = [] } = {}) {
  const shown = [];
  const badges = [];
  const listeners = new Map();
  const self = {
    ...(settings ? { JSKIT_PUSH: settings } : {}),
    addEventListener: (type, listener) => listeners.set(type, listener),
    registration: { showNotification: async (title, options) => shown.push([title, options]) },
    location: { origin: "https://app.example" },
    clients: { matchAll: async () => windows, openWindow: async () => {} },
    navigator: appBadge ? { setAppBadge: async (count) => badges.push(count), clearAppBadge: async () => badges.push("cleared") } : {}
  };
  vm.runInNewContext(SOURCE, { self, URL });
  async function push(message) {
    const waits = [];
    listeners.get("push")({ data: { json: () => message }, waitUntil: (promise) => waits.push(promise) });
    await Promise.all(waits);
  }
  async function tap(data, action = "") {
    const waits = [];
    listeners.get("notificationclick")({ action, notification: { close() {}, data }, waitUntil: (promise) => waits.push(promise) });
    await Promise.all(waits);
  }
  return { push, tap, shown, badges };
}

test("a push shows the app's own icon and badge images when its worker names them, and none otherwise", async () => {
  const named = worker({ settings: { icon: "/app-icons/icon-192.png", badge: "/app-icons/badge-96.png" } });
  await named.push({ title: "Ada", body: "Lunch?" });
  assert.equal(named.shown[0][1].icon, "/app-icons/icon-192.png");
  assert.equal(named.shown[0][1].badge, "/app-icons/badge-96.png");
  const plain = worker();
  await plain.push({ title: "Ada" });
  assert.deepEqual([plain.shown[0][1].icon, plain.shown[0][1].badge], [undefined, undefined]);
});

test("a push's numeric badge sets the app icon's count, 0 clears it, and a browser without app badges is left alone", async () => {
  const app = worker();
  await app.push({ title: "Ada", badge: 3 });
  await app.push({ title: "Read", badge: 0 });
  await app.push({ title: "No count" });
  assert.deepEqual(app.badges, [3, "cleared"]);
  const browser = worker({ appBadge: false });
  await browser.push({ title: "Ada", badge: 3 });
  assert.equal(browser.shown.length, 1, "the notification still shows");
});

test("a tap posts its page to the app's open window even when the browser refuses to focus it", async () => {
  const posted = [];
  const open = {
    url: "https://app.example/home",
    focus: async () => { throw new Error("Not allowed to focus a window."); },
    postMessage: (message) => posted.push(message)
  };
  await worker({ windows: [open] }).tap({ url: "/chats/7", data: { chat: 7 } }, "reply");
  // Made inside the worker's own context, whose Object is another one: compared by value.
  assert.deepEqual(JSON.parse(JSON.stringify(posted)), [{ type: "jskit-push-tap", url: "/chats/7", action: "reply", data: { chat: 7 } }]);
});
