import { Browser } from "@capacitor/browser";
import { resolveCapacitorAbsoluteHttpUrl } from "./apiRequestClient.js";
import { pageLocation } from "../browser.js";
import { createTextError } from "../i18n.js";

function resolveCapacitorLaunchUrl(url = "", apiBaseUrl = "") {
  return resolveCapacitorAbsoluteHttpUrl(url, apiBaseUrl, {
    emptyUrlMessage: "jskit.mobile.oauth.urlRequired",
    missingApiBaseUrlMessage: "jskit.mobile.oauth.apiBaseUrlRequired",
    invalidUrlProtocolMessage: "jskit.mobile.oauth.urlProtocol"
  });
}

/**
 * Inside the app, a provider sign-in starts in JSON: the start route answers the provider's address and the attempt's
 * key, which the app holds (its requests carry no cookies) until the provider's return opens the app again, and the
 * provider opens in the system browser. On the web the page goes to the start route, as ever.
 * @param {object} options
 * @param {import("../types.js").CapacitorAppAdapter} options.adapter
 * @param {{ open: (options: { url: string }) => Promise<void> }} [options.browserPlugin]
 * @param {Pick<import("../types.js").PageLocation, "assign">} [options.location]
 * @param {string} [options.apiBaseUrl]
 * @param {typeof fetch} [options.fetchImpl]
 */
function createCapacitorAwareOAuthLaunchClient({
  adapter,
  browserPlugin = Browser,
  location = pageLocation(),
  apiBaseUrl = "",
  // readable-check: allow no-raw-network - platform object: the sign-in start, at the absolute server address resolveCapacitorLaunchUrl gives, before any session exists
  fetchImpl = (...args) => globalThis.fetch(...args)
}) {
  let heldAttempt = "";

  async function startInApp(startUrl) {
    const response = await fetchImpl(resolveCapacitorLaunchUrl(startUrl, apiBaseUrl), {
      headers: { accept: "application/json", "x-jskit-client": "app" }
    });
    const started = await response.json();
    if (!response.ok || !started?.url || !started?.attempt) {
      throw Object.assign(new Error(String(started?.error || "The sign-in could not start.")), { status: response.status });
    }
    heldAttempt = String(started.attempt);
    return String(started.url);
  }

  async function open({ url = "" } = {}) {
    const normalizedUrl = String(url || "").trim();
    if (!normalizedUrl) {
      throw createTextError("jskit.mobile.oauth.urlRequired");
    }

    if (adapter.available === true) {
      await browserPlugin.open({ url: await startInApp(normalizedUrl) });
      return true;
    }

    location.assign(normalizedUrl);
    return true;
  }

  /** The key of the sign-in the app started, once; "" when none is held. */
  function takeAttempt() {
    const attempt = heldAttempt;
    heldAttempt = "";
    return attempt;
  }

  return Object.freeze({
    open,
    takeAttempt
  });
}

export { createCapacitorAwareOAuthLaunchClient, resolveCapacitorLaunchUrl };
