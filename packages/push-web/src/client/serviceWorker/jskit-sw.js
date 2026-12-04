// JSKIT's service worker: it shows the server's web push notifications and opens their page when tapped. It caches
// nothing, so it never answers a request in place of the server. An app with a worker of its own (an offline page,
// cached build files) registers that one instead (`config.push.serviceWorker`), which loads this one first with
// `importScripts("/jskit-sw.js")`. Such a worker may name the notifications' icon and badge image there, read when each
// push arrives: `self.JSKIT_PUSH = { icon: "/app-icons/icon-192.png", badge: "/app-icons/badge-96.png" }`.

// Its handlers are the worker's own events, which last as long as the worker, so none is ever removed.

function onInstall() {
  self.skipWaiting();
}

function onActivate(event) {
  event.waitUntil(self.clients.claim());
}

// The app's own image paths for a notification's icon and badge, from self.JSKIT_PUSH; none when it names none.
function notificationImages() {
  const settings = self.JSKIT_PUSH && typeof self.JSKIT_PUSH === "object" ? self.JSKIT_PUSH : {};
  return Object.fromEntries(["icon", "badge"].filter((name) => typeof settings[name] === "string" && settings[name]).map((name) => [name, settings[name]]));
}

// A message's numeric badge is the count the app's icon shows, where the browser has an app badge; 0 clears it.
async function showAppBadge(badge) {
  const count = Number(badge);
  if (badge === undefined || badge === null || !Number.isFinite(count) || !self.navigator?.setAppBadge) return;
  try {
    if (count > 0) await self.navigator.setAppBadge(count);
    else await self.navigator.clearAppBadge();
  } catch {
    // The browser keeps no badge for this app (not installed, or the person turned badges off).
  }
}

function onPush(event) {
  let message = {};
  try {
    message = event.data ? event.data.json() : {};
  } catch {
    message = {};
  }
  const title = String(message.title || "");
  if (!title) return;
  event.waitUntil(Promise.all([
    self.registration.showNotification(title, {
      body: String(message.body || ""),
      ...notificationImages(),
      tag: message.group || undefined,
      renotify: Boolean(message.group),
      data: { url: String(message.url || ""), data: message.data || {} },
      actions: Array.isArray(message.actions) ? message.actions.slice(0, 2) : []
    }),
    showAppBadge(message.badge)
  ]));
}

// A tap opens only the app's own pages, never another site or scheme.
function ownPage(url) {
  return typeof url === "string" && url.startsWith("/") && !url.startsWith("//") ? url : "/";
}

function onNotificationClick(event) {
  event.notification.close();
  const { url, data } = event.notification.data || {};
  const page = ownPage(url);
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const open = windows.find((client) => new URL(client.url).origin === self.location.origin);
    if (open) {
      // A browser may refuse to focus the window (no user activation): its page still opens there.
      await open.focus().catch(() => {});
      open.postMessage({ type: "jskit-push-tap", url: page, action: event.action || "", data: data || {} });
      return;
    }
    await self.clients.openWindow(page);
  })());
}

// readable-check: allow released-listeners - platform object: a service worker's own events, which last as long as the worker
self.addEventListener("install", onInstall);
// readable-check: allow released-listeners - platform object: a service worker's own events, which last as long as the worker
self.addEventListener("activate", onActivate);
// readable-check: allow released-listeners - platform object: a service worker's own events, which last as long as the worker
self.addEventListener("push", onPush);
// readable-check: allow released-listeners - platform object: a service worker's own events, which last as long as the worker
self.addEventListener("notificationclick", onNotificationClick);
