import { APP_HEADERS } from "../../shared/appHeaders.js";
import { createTextError } from "../i18n.js";

const API_ROUTE_PREFIXES = Object.freeze([
  "/api",
  "/socket.io"
]);

// Each message is one of this package's message keys or a caller's own text.
function parseAbsoluteHttpUrl(url = "", {
  apiBaseUrl = "",
  emptyUrlMessage = "jskit.mobile.apiRequest.urlRequired",
  missingApiBaseUrlMessage = "jskit.mobile.apiRequest.apiBaseUrlRequired",
  invalidApiBaseUrlMessage = "jskit.mobile.apiRequest.apiBaseUrlInvalid",
  invalidApiBaseUrlProtocolMessage = "jskit.mobile.apiRequest.apiBaseUrlProtocol",
  invalidUrlProtocolMessage = "jskit.mobile.apiRequest.urlProtocol"
} = {}) {
  const normalizedUrl = String(url || "").trim();
  if (!normalizedUrl) {
    throw createTextError(emptyUrlMessage);
  }

  let absoluteUrl = null;
  try {
    absoluteUrl = new URL(normalizedUrl);
  } catch {}

  if (absoluteUrl) {
    const protocol = String(absoluteUrl.protocol || "").toLowerCase();
    if (protocol !== "http:" && protocol !== "https:") {
      throw createTextError(invalidUrlProtocolMessage);
    }
    return absoluteUrl.toString();
  }

  const normalizedApiBaseUrl = String(apiBaseUrl || "").trim();
  if (!normalizedApiBaseUrl) {
    throw createTextError(missingApiBaseUrlMessage);
  }

  let baseUrl;
  try {
    baseUrl = new URL(normalizedApiBaseUrl);
  } catch {
    throw createTextError(invalidApiBaseUrlMessage);
  }

  const baseProtocol = String(baseUrl.protocol || "").toLowerCase();
  if (baseProtocol !== "http:" && baseProtocol !== "https:") {
    throw createTextError(invalidApiBaseUrlProtocolMessage);
  }

  return new URL(normalizedUrl, baseUrl).toString();
}

function resolveCapacitorAbsoluteHttpUrl(url = "", apiBaseUrl = "", messages = {}) {
  return parseAbsoluteHttpUrl(url, {
    ...messages,
    apiBaseUrl
  });
}

function isCapacitorApiRequestTarget(url = "") {
  const normalizedUrl = String(url || "").trim();
  if (!normalizedUrl.startsWith("/")) {
    return false;
  }
  return API_ROUTE_PREFIXES.some((prefix) => normalizedUrl === prefix || normalizedUrl.startsWith(`${prefix}/`));
}

function normalizeFetchInput(input = "") {
  if (typeof input === "string") {
    return Object.freeze({
      rawUrl: input,
      rebuild(nextUrl) {
        return nextUrl;
      }
    });
  }

  if (input instanceof URL) {
    return Object.freeze({
      rawUrl: input.toString(),
      rebuild(nextUrl) {
        return nextUrl;
      }
    });
  }

  if (input instanceof Request) {
    return Object.freeze({
      rawUrl: String(input.url || ""),
      rebuild(nextUrl) {
        return new Request(nextUrl, input);
      }
    });
  }

  return Object.freeze({
    rawUrl: "",
    rebuild() {
      return input;
    }
  });
}

const NO_APP_HEADERS = Object.freeze({});

function ignoreUpdateRequired() {}

/**
 * The request's init with the app's headers added to the headers it already has (from `init`, or the Request).
 * @param {RequestInfo | URL} input
 * @param {RequestInit | undefined} init
 * @param {Record<string, string>} appHeaders
 */
function withAppHeaders(input, init, appHeaders) {
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  for (const [name, value] of Object.entries(appHeaders)) {
    headers.set(name, value);
  }
  return { ...init, headers };
}

/**
 * @param {object} options
 * @param {typeof fetch} [options.fetchImpl]
 * @param {import("../types.js").CapacitorAppAdapter} options.adapter
 * @param {string} [options.apiBaseUrl]
 * @param {Record<string, string>} [options.appHeaders] Headers every API request carries, such as the app's version.
 * @param {(update: "native" | "bundle") => void} [options.onUpdateRequired] Called when the server answers 426, with
 *   the update it asks for (`x-jskit-update-required`): a store update of the app, or its live bundle.
 */
function createCapacitorAwareFetch({
  // readable-check: allow no-raw-network - platform object: the page's own fetch, which this wrapper sends the app's server requests through with the server's address and the app's headers
  fetchImpl = globalThis.fetch,
  adapter,
  apiBaseUrl = "",
  appHeaders = NO_APP_HEADERS,
  onUpdateRequired = ignoreUpdateRequired
}) {
  return async function capacitorAwareFetch(input, init) {
    if (adapter.available !== true) {
      return fetchImpl(input, init);
    }

    const normalizedInput = normalizeFetchInput(input);
    if (!isCapacitorApiRequestTarget(normalizedInput.rawUrl)) {
      return fetchImpl(input, init);
    }

    const resolvedUrl = resolveCapacitorAbsoluteHttpUrl(normalizedInput.rawUrl, apiBaseUrl, {
      emptyUrlMessage: "jskit.mobile.apiRequest.requestUrlRequired",
      missingApiBaseUrlMessage: "jskit.mobile.apiRequest.apiBaseUrlRequiredForRequests",
      invalidUrlProtocolMessage: "jskit.mobile.apiRequest.requestUrlProtocol"
    });

    const sentInit = appHeaders === NO_APP_HEADERS ? init : withAppHeaders(input, init, appHeaders);
    const response = await fetchImpl(normalizedInput.rebuild(resolvedUrl), sentInit);
    if (response.status === 426) {
      onUpdateRequired(response.headers.get(APP_HEADERS.updateRequired) === "bundle" ? "bundle" : "native");
    }
    return response;
  };
}

export {
  NO_APP_HEADERS,
  createCapacitorAwareFetch,
  isCapacitorApiRequestTarget,
  resolveCapacitorAbsoluteHttpUrl
};
