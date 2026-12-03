import { createTextError } from "./i18n.js";

// What this package reads from the browser, written once. Outside a browser, as in a test, there is no window.

/** The page's location outside a browser: it has no origin and refuses to navigate. */
const NO_PAGE_LOCATION = Object.freeze({
  origin: "",
  assign() {
    throw createTextError("jskit.mobile.oauth.browserUnavailable");
  }
});

/**
 * The page's location, or NO_PAGE_LOCATION outside a browser.
 * @returns {import("./types.js").PageLocation}
 */
function pageLocation() {
  return typeof window === "object" && window.location ? window.location : NO_PAGE_LOCATION;
}

/**
 * Calls `handler(true)` when the page becomes visible and `handler(false)` when it is hidden: the web's foreground and
 * background. Outside a browser nothing changes.
 * @param {(visible: boolean) => void} handler
 * @returns {() => void}
 */
function subscribeToPageVisibility(handler) {
  if (typeof document !== "object") {
    return () => {};
  }
  const onChange = () => handler(document.visibilityState === "visible");
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

/**
 * Opens the browser's share sheet where it has one.
 * @param {{ title?: string, text?: string, url?: string }} content
 * @returns {Promise<boolean>} Whether a share sheet opened.
 */
async function browserShare(content) {
  // readable-check: allow method-probe - platform object: navigator.share exists only in some browsers
  if (typeof navigator !== "object" || typeof navigator.share !== "function") {
    return false;
  }
  await navigator.share(content);
  return true;
}

export { browserShare, pageLocation, subscribeToPageVisibility };
