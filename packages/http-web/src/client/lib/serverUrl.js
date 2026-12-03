import { getClientAppConfig, resolveMobileConfig } from "@jskit-ai/kernel/client";

// Where the app's server is. On the web the page comes from the server, so a server path stays as it is. Inside a
// Capacitor app the screens are bundled and load from capacitor://localhost or https://localhost, so a server path
// goes to config.mobile.apiBaseUrl. Capacitor's native bridge puts Capacitor on the page, and says it is native.

/** Whether the page runs inside a native Capacitor app; on the web and outside a browser it does not. */
function runsInNativeApp() {
  // readable-check: allow method-probe - platform object: Capacitor's native bridge adds window.Capacitor only inside the app
  return typeof globalThis.Capacitor?.isNativePlatform === "function" && globalThis.Capacitor.isNativePlatform() === true;
}

/** The server's address inside the app (config.mobile.apiBaseUrl); "" on the web, where paths stay relative. */
function appServerAddress() {
  return runsInNativeApp() ? resolveMobileConfig(getClientAppConfig()).apiBaseUrl : "";
}

function pageOrigin() {
  return typeof location === "object" ? location.origin : "";
}

/**
 * The URL to call for a path on the app's own server: the path itself on the web, and the server's address joined to
 * it inside the app. Anything else, a relative path or another site's address, is refused, since only the server's
 * own paths may go through here.
 * @param {string} path A server path such as "/api/things?page=2", or an absolute URL of the server itself.
 * @param {{ address?: string }} [options] The server's address; "" on the web. Defaults to the app's.
 */
function serverUrl(path, { address = appServerAddress() } = {}) {
  const text = String(path || "");
  const serverOrigin = address ? new URL(address).origin : pageOrigin();
  const isServerPath = text.startsWith("/") && !text.startsWith("//");
  const isServerAbsolute = /^https?:\/\//iu.test(text) && serverOrigin !== "" && new URL(text).origin === serverOrigin;
  if (!isServerPath && !isServerAbsolute) {
    throw new TypeError(`serverUrl() takes a server path starting with "/", not ${JSON.stringify(text)}.`);
  }
  if (!address || isServerAbsolute) {
    return text;
  }
  return new URL(text, address).toString();
}

export { appServerAddress, serverUrl };
