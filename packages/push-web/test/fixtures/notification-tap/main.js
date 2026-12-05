import { createWebPushDevice } from "../../../src/client/native/pushDevice.js";

// A page of an app under push-web's service worker. Its pages start push-web's web device and follow each tap's page
// in place, as PushClientProvider's routing does, and keep the taps in `window.taps`; a page under /quiet is one
// without push-web's client, which never takes a tap. `?framed` adds a frame of a quiet page of the same app.
window.taps = [];
navigator.serviceWorker.register("/jskit-sw.js", { scope: "/" });
if (!location.pathname.startsWith("/quiet")) {
  const device = createWebPushDevice({ navigator, notification: Notification, storage: localStorage, serviceWorker: "/jskit-sw.js" });
  device.onTap((tap) => {
    window.taps.push(tap);
    history.pushState(null, "", tap.url);
  });
}
if (new URLSearchParams(location.search).has("framed")) {
  document.body.append(Object.assign(document.createElement("iframe"), { src: "/quiet/frame", title: "Quiet frame" }));
}
