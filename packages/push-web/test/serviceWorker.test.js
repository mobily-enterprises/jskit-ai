import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

// push-web's service worker run as a browser runs it, in a context of its own whose `self` is a stand-in worker: what a
// push shows, with the app's icon and badge images, and the count the app's icon shows.
const SOURCE = readFileSync(new URL("../src/client/serviceWorker/jskit-sw.js", import.meta.url), "utf8");

// `answerAfter` stands in for the worker's wait for a page's answer to a tap: ended straight away, it is a page that never answers.
function worker({ settings, appBadge = true, windows = [], answerAfter = setTimeout } = {}) {
  const shown = [];
  const badges = [];
  const opened = [];
  const listeners = new Map();
  const self = {
    ...(settings ? { JSKIT_PUSH: settings } : {}),
    addEventListener: (type, listener) => listeners.set(type, listener),
    registration: { showNotification: async (title, options) => shown.push([title, options]) },
    location: { origin: "https://app.example" },
    clients: { matchAll: async () => windows, openWindow: async (page) => opened.push(page) },
    navigator: appBadge ? { setAppBadge: async (count) => badges.push(count), clearAppBadge: async () => badges.push("cleared") } : {}
  };
  vm.runInNewContext(SOURCE, { self, URL, MessageChannel, setTimeout: answerAfter, clearTimeout, setInterval, clearInterval, crypto });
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
  return { push, tap, shown, badges, opened };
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
    frameType: "top-level",
    focus: async () => { throw new Error("Not allowed to focus a window."); },
    // push-web's page answers on the port it is given (pushDevice.js's onTap).
    postMessage: (message, [port]) => {
      posted.push(message);
      port.postMessage("taken");
    },
    navigate: async () => { throw new Error("The page took the tap: no navigation."); }
  };
  const app = worker({ windows: [open] });
  await app.tap({ url: "/chats/7", data: { chat: 7 } }, "reply");
  // Made inside the worker's own context, whose Object is another one: compared by value.
  const [{ id, ...tap }] = JSON.parse(JSON.stringify(posted));
  assert.deepEqual(tap, { type: "jskit-push-tap", url: "/chats/7", action: "reply", data: { chat: 7 } });
  assert.match(id, /^[0-9a-f-]{36}$/u);
  assert.equal(posted.length, 1, "a page that answers is posted the tap once");
  assert.deepEqual(app.opened, []);
});

test("a tap goes to the app's top-level window, not a frame of it, and moves a window whose page never answers", async () => {
  const navigated = [];
  const window = (url, frameType) => ({
    url, frameType, focus: async () => {}, postMessage: () => {}, navigate: async (page) => navigated.push([url, page])
  });
  const app = worker({ windows: [window("https://app.example/frame", "nested"), window("https://app.example/quiet", "top-level")], answerAfter: (settle) => queueMicrotask(settle) });
  await app.tap({ url: "/chats/7" });
  assert.deepEqual(navigated, [["https://app.example/quiet", "/chats/7"]]);
  assert.deepEqual(app.opened, []);
});

test("a push without a title shows nothing, and a push with three buttons shows the first two", async () => {
  const app = worker();
  await app.push({ body: "No title" });
  await app.push({ title: "" });
  assert.equal(app.shown.length, 0);
  await app.push({ title: "Ada", actions: [{ action: "reply", title: "Reply" }, { action: "read", title: "Mark read" }, { action: "mute", title: "Mute" }] });
  assert.deepEqual(JSON.parse(JSON.stringify(app.shown[0][1].actions)), [{ action: "reply", title: "Reply" }, { action: "read", title: "Mark read" }]);
});

test("a tap with no window of the app open opens its page in a new window", async () => {
  const app = worker({ windows: [{ url: "https://other.example/", frameType: "top-level" }] });
  await app.tap({ url: "/chats/7" });
  assert.deepEqual(app.opened, ["/chats/7"]);
});

test("a tap naming another site or scheme opens the app's home page instead", async () => {
  for (const url of ["https://evil.example/x", "//evil.example/x", "javascript:alert(1)", undefined]) {
    const closed = worker();
    await closed.tap({ url });
    assert.deepEqual(closed.opened, ["/"], `no window: ${url}`);
    const navigated = [];
    const quiet = { url: "https://app.example/quiet", frameType: "top-level", focus: async () => {}, postMessage: () => {}, navigate: async (page) => navigated.push(page) };
    const open = worker({ windows: [quiet], answerAfter: (settle) => queueMicrotask(settle) });
    await open.tap({ url });
    assert.deepEqual([navigated, open.opened], [["/"], []], `open window: ${url}`);
  }
});

test("a window the worker cannot move, whose page never answered, leaves the tap's page to a new window", async () => {
  const uncontrolled = { url: "https://app.example/quiet", frameType: "top-level", focus: async () => {}, postMessage: () => {}, navigate: async () => { throw new TypeError("This window is not controlled."); } };
  const app = worker({ windows: [uncontrolled], answerAfter: (settle) => queueMicrotask(settle) });
  await app.tap({ url: "/chats/7" });
  assert.deepEqual(app.opened, ["/chats/7"]);
});
