import { createTransientRetryHttpClient } from "@jskit-ai/http-runtime/client";
import { appServerAddress, serverUrl } from "./serverUrl.js";

function normalizeOptions(value = null) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

/**
 * The page's HTTP client: cookies and CSRF as the web needs them, and every server path sent to the app's server.
 * @param {Record<string, unknown> & { serverAddress?: string }} [options] serverAddress defaults to the app's.
 */
function createHttpWebClient(options = {}) {
  const { serverAddress = appServerAddress(), ...source } = normalizeOptions(options);
  const sourceCsrf = normalizeOptions(source.csrf);

  return createTransientRetryHttpClient({
    resolveRequestUrl: (url) => (url.startsWith("/") ? serverUrl(url, { address: serverAddress }) : url),
    ...source,
    credentials: source.credentials ?? "include",
    csrf: {
      sessionPath: "/api/session",
      ...sourceCsrf
    }
  });
}

// readable-check: allow module-state - shared resource: every request on the page goes through the one configured client
let httpWebClient = createHttpWebClient();

// readable-check: allow method-probe - input validation: configureHttpWebClient takes a ready client or the options to create one
function isHttpClient(source) {
  return typeof source.request === "function";
}

/**
 * @param {import("../types.js").HttpClient | Record<string, unknown>} [optionsOrClient]
 * @returns {import("../types.js").HttpClient}
 */
function configureHttpWebClient(optionsOrClient = {}) {
  const source = normalizeOptions(optionsOrClient);
  httpWebClient = isHttpClient(source) ? source : createHttpWebClient(source);
  return httpWebClient;
}

/** @returns {import("../types.js").HttpClient} */
function getHttpWebClient() {
  return httpWebClient;
}

export {
  configureHttpWebClient,
  createHttpWebClient,
  getHttpWebClient,
  httpWebClient
};
