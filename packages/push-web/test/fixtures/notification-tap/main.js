import { createWebPushDevice } from "../../../src/client/native/pushDevice.js";

// A page of an app under push-web's service worker. Its pages start push-web's web device as the app boots and follow
// each tap's page in place, as PushClientProvider's routing does, and keep the taps in `window.taps`; a page under
// /quiet is one without push-web's client, which never takes a tap, and a page under /late starts it a second after it
// loaded, as an app still starting does. `?framed` adds a frame of a quiet page of the same app.
window.taps = [];
navigator.serviceWorker.register("/jskit-sw.js", { scope: "/" });

function startPush() {
  const device = createWebPushDevice({ navigator, notification: Notification, storage: localStorage, serviceWorker: "/jskit-sw.js" });
  device.onTap((tap) => {
    window.taps.push(tap);
    history.pushState(null, "", tap.url);
  });
  window.pushStarted = true;
}

if (location.pathname.startsWith("/late")) setTimeout(startPush, 1000);
else if (!location.pathname.startsWith("/quiet")) startPush();
if (new URLSearchParams(location.search).has("framed")) {
  document.body.append(Object.assign(document.createElement("iframe"), { src: "/quiet/frame", title: "Quiet frame" }));
}
