import { buildDecodeError, buildHttpError, buildNetworkError } from "./errors.js";
import { hasHeader, setHeaderIfMissing } from "./headers.js";
import { shouldRetryForCsrfFailure } from "./retry.js";
import { appendQueryString, isRecord } from "@jskit-ai/kernel/shared/support";
import { parseJsonSafely, readFileResponse, readNdjsonStream, readNdjsonText } from "./responseBody.js";
import {
  JSON_API_CONTENT_TYPE,
  decodeJsonApiResourceDocument,
  encodeJsonApiResourceRequestBody,
  encodeJsonApiResourceQuery,
  normalizeJsonApiClientTransport
} from "./jsonApiResourceTransport.js";

const DEFAULT_UNSAFE_METHODS = Object.freeze(["POST", "PUT", "PATCH", "DELETE"]);
const DEFAULT_NDJSON_CONTENT_TYPE = "application/x-ndjson";
const DEFAULT_READ_TIMEOUT_MS = 30_000;

function requestSignalWithDeadline(signal, timeoutMs) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("Request timeoutMs must be a positive finite integer.");
  }
  const deadline = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

function normalizeMethod(method) {
  return String(method || "GET")
    .trim()
    .toUpperCase();
}

/**
 * True when a request asks for its answer as a file (`response: "file"`); any other value but none is refused.
 * @param {unknown} response
 */
function wantsFileResponse(response) {
  if (response !== undefined && response !== "file") {
    throw new TypeError("Request response must be \"file\" or left out.");
  }
  return response === "file";
}

function resolveUnsafeMethods(methods) {
  return new Set(methods.map((method) => normalizeMethod(method)).filter(Boolean));
}

function fetchWithGlobalFetch(url, config) {
  // readable-check: allow method-probe - platform object: a runtime without a global fetch needs fetchImpl
  if (typeof fetch !== "function") {
    throw new Error("createHttpClient requires fetchImpl when global fetch is unavailable.");
  }
  return fetch(url, config);
}

function keepRequestUrl(url) {
  return url;
}

function keepHeaders() {}

async function ignoreRequestOutcome() {}

/** Returns null, which keeps the client's own CSRF retry rule. */
function useCsrfRetryRule() {
  return null;
}

function useContentTypeForStream() {
  return false;
}

function ignoreStreamEvent() {}

function ignoreMalformedLine() {}

function normalizeResolvedRequestUrl(value, fallback = "") {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }

  return String(value);
}

function resolveRequestState(state) {
  const resolvedState = state && typeof state === "object" ? state : {};
  if (typeof resolvedState.csrfRetried !== "boolean") {
    resolvedState.csrfRetried = false;
  }

  return resolvedState;
}

function isObjectBody(value) {
  return Boolean(value) && typeof value === "object" && !(value instanceof FormData);
}

function isQueryValuePresent(value) {
  if (Array.isArray(value)) {
    return value.some((entry) => String(entry ?? "").trim());
  }
  return String(value ?? "").trim().length > 0;
}

function appendRequestQueryToUrl(url, query = null, transport = null) {
  const normalizedUrl = String(url || "").trim();
  if (!normalizedUrl) {
    return "";
  }

  const encodedQuery = transport ? encodeJsonApiResourceQuery(query, transport) : query;

  if (!isRecord(encodedQuery)) {
    return normalizedUrl;
  }

  const searchParams = new URLSearchParams();
  for (const [key, rawValue] of Object.entries(encodedQuery)) {
    const normalizedKey = String(key || "").trim();
    if (!normalizedKey || !isQueryValuePresent(rawValue)) {
      continue;
    }

    const values = Array.isArray(rawValue) ? rawValue : [rawValue];
    for (const value of values) {
      const normalizedValue = String(value ?? "").trim();
      if (!normalizedValue) {
        continue;
      }
      searchParams.append(normalizedKey, normalizedValue);
    }
  }

  const serializedQuery = searchParams.toString();
  if (!serializedQuery) {
    return normalizedUrl;
  }

  return appendQueryString(normalizedUrl, serializedQuery);
}

/**
 * @typedef {object} HttpClientHooks
 * @property {(request: object) => void | Promise<void>} [decorateHeaders] Adds headers to a request before it is sent.
 * @property {(failure: object) => void | Promise<void>} [onFailure]
 * @property {(success: object) => void | Promise<void>} [onSuccess]
 * @property {(error: Error) => void | Promise<void>} [onUnauthorized]
 * @property {(failure: object) => void | Promise<void>} [onRetryableFailure]
 * @property {(failure: object) => boolean | null | Promise<boolean | null>} [shouldRetryRequest] null keeps the CSRF retry rule.
 * @property {(result: object) => boolean | Promise<boolean>} [shouldTreatAsNdjsonStream]
 */

/**
 * A Capacitor app's session, which it keeps itself instead of in cookies: what each request carries, how to get new
 * tokens when one is refused, and where a sign-in's tokens go.
 * @typedef {object} AppCredentials
 * @property {boolean} active True inside an app; a web page has none.
 * @property {string} [serverOrigin] The app's own server's origin (config.mobile.apiBaseUrl's), the one other address
 *   its token goes to besides a server path ("/api/..."); without it, server paths alone.
 * @property {() => Promise<string>} authorization The Authorization header value, or "" when signed out.
 * @property {() => Promise<boolean>} refresh New tokens for the refresh token; false when there are none to get.
 * @property {(appSession: { accessToken: string, refreshToken: string, expiresIn: number }) => Promise<void>} save
 * @property {() => Promise<void>} signOut Ends the session on the server, then forgets its tokens.
 */

/** A web page's: cookies and CSRF, as ever. */
const NO_APP_CREDENTIALS = Object.freeze({
  active: false,
  async authorization() {
    return "";
  },
  async refresh() {
    return false;
  },
  async save() {},
  async signOut() {}
});

// readable-check: allow module-state - shared resource: every HTTP client on the page sends the app's one session
let pageAppCredentials = NO_APP_CREDENTIALS;

/**
 * Sets the page's app credentials, which every HTTP client made without its own uses from its next request on: auth
 * sets them once inside a Capacitor app. NO_APP_CREDENTIALS puts the web's cookies and CSRF back.
 * @param {AppCredentials} credentials
 */
function configureAppCredentials(credentials) {
  pageAppCredentials = credentials;
}

/** The page's app credentials, read at each request, so a client made before they were set uses them too. */
const PAGE_APP_CREDENTIALS = Object.freeze({
  get active() {
    return pageAppCredentials.active;
  },
  get serverOrigin() {
    return pageAppCredentials.serverOrigin;
  },
  authorization: () => pageAppCredentials.authorization(),
  refresh: () => pageAppCredentials.refresh(),
  save: (appSession) => pageAppCredentials.save(appSession),
  signOut: () => pageAppCredentials.signOut()
});

/** Signs the page's app session out (revoked on the server, then forgotten); on the web it does nothing. */
function signOutAppCredentials() {
  return pageAppCredentials.signOut();
}

// Resolves a server path as fetch would, to see whether it stays on the server it is sent to.
const SERVER_PATH_BASE = "http://server-path.invalid";

/**
 * Whether a request goes to the app's own server: a server path ("/api/notes"), or an address on the credentials'
 * server origin. The token goes nowhere else: an address on another site gets neither it nor the app's header. A path
 * is judged by resolving it as fetch does, not by its first characters: "//host", "/\host" and "/<tab>/host" all
 * leave the server.
 * @param {AppCredentials} appCredentials
 * @param {string} url
 */
function goesToAppServer(appCredentials, url) {
  const text = String(url || "");
  if (text.startsWith("/")) {
    try {
      return new URL(text, SERVER_PATH_BASE).origin === SERVER_PATH_BASE;
    } catch {
      return false;
    }
  }
  const serverOrigin = String(appCredentials.serverOrigin || "");
  try {
    return serverOrigin !== "" && new URL(text).origin === serverOrigin;
  } catch {
    return false;
  }
}

/**
 * An app's request to its own server says it is one, and carries its token when it has one; one to another site
 * carries neither.
 * @param {AppCredentials} appCredentials
 * @param {Record<string, string>} headers
 * @param {string} url
 */
async function addAppHeaders(appCredentials, headers, url) {
  if (!goesToAppServer(appCredentials, url)) {
    return;
  }
  headers["x-jskit-client"] = "app";
  const authorization = await appCredentials.authorization();
  if (authorization) {
    headers.authorization = authorization;
  }
}

/**
 * The headers a request the page sends itself needs to reach the server as an HTTP client's request does, such as an
 * XMLHttpRequest upload that reports its progress. On the web there are none: the cookie signs it in. Inside an app
 * they are `x-jskit-client: app` and the app's token, and the request sends no cookie (`withCredentials` false). After
 * a 401, refreshAppCredentials() renews the token once; when it answers true, send the request again with these
 * headers read anew. A request to another site (a storage service's upload address) gets none.
 * @param {string} url The address the request goes to.
 * @returns {Promise<Record<string, string>>}
 */
async function appRequestHeaders(url) {
  if (typeof url !== "string" || url === "") {
    throw new TypeError("appRequestHeaders(url) needs the address the request goes to: the app's token goes only to its own server.");
  }
  const headers = {};
  if (PAGE_APP_CREDENTIALS.active) {
    await addAppHeaders(PAGE_APP_CREDENTIALS, headers, url);
  }
  return headers;
}

/**
 * Renews the app's token once, after a request the page sent itself was answered 401: true when there is a new one
 * to send, false on the web or when the session is gone.
 * @returns {Promise<boolean>}
 */
async function refreshAppCredentials() {
  return PAGE_APP_CREDENTIALS.active ? PAGE_APP_CREDENTIALS.refresh() : false;
}

/**
 * The page's fetch, for code that reads the response itself (the session and bootstrap reads): on the web it is
 * fetch; inside an app the request carries the app's headers and token and no cookie, and a 401 refreshes the tokens
 * once and tries again, as an HTTP client's request does.
 * @param {string} url
 * @param {RequestInit & { headers?: Record<string, string> }} [init] Headers as a plain object.
 * @returns {Promise<Response>}
 */
async function appFetch(url, init = {}) {
  if (!PAGE_APP_CREDENTIALS.active) {
    return fetchWithGlobalFetch(url, init);
  }
  async function send() {
    const headers = { ...init.headers };
    await addAppHeaders(PAGE_APP_CREDENTIALS, headers, url);
    return fetchWithGlobalFetch(url, { ...init, headers, credentials: "omit" });
  }
  const response = await send();
  // A 401 from another site never saw the token: refreshing it would spend a rotation for nothing.
  if (Number(response.status) === 401 && goesToAppServer(PAGE_APP_CREDENTIALS, url) && await PAGE_APP_CREDENTIALS.refresh()) {
    return send();
  }
  return response;
}

/**
 * An HTTP client that sends JSON and JSON:API requests, keeps a CSRF token for
 * unsafe methods and reads NDJSON streams.
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchImpl] The global fetch unless given.
 * @param {(url: string, context: object) => string | Promise<string>} [options.resolveRequestUrl]
 * @param {HttpClientHooks} [options.hooks]
 * @param {string[]} [options.unsafeMethods]
 * @param {{ enabled?: boolean, sessionPath?: string, headerName?: string, tokenField?: string, retryableErrorCodes?: string[] }} [options.csrf]
 * @param {RequestCredentials} [options.credentials]
 * @param {number} [options.readTimeoutMs]
 * @param {AppCredentials} [options.appCredentials] Inside a Capacitor app: requests carry its token, no cookie and no
 *   CSRF token, a 401 refreshes the tokens once and tries again, and a sign-in's `appSession` is kept.
 */
function createHttpClient({
  fetchImpl = fetchWithGlobalFetch,
  resolveRequestUrl: resolveConfiguredRequestUrl = keepRequestUrl,
  hooks = {},
  unsafeMethods: configuredUnsafeMethods = DEFAULT_UNSAFE_METHODS,
  csrf: {
    enabled: csrfEnabledByDefault = true,
    sessionPath: csrfSessionPath = "/api/session",
    headerName: csrfHeaderName = "csrf-token",
    tokenField: csrfTokenField = "csrfToken",
    retryableErrorCodes: csrfRetryableErrorCodes
  } = {},
  credentials = "same-origin",
  readTimeoutMs = DEFAULT_READ_TIMEOUT_MS,
  appCredentials = PAGE_APP_CREDENTIALS
} = {}) {
  const {
    decorateHeaders: decorateConfiguredHeaders = keepHeaders,
    onFailure = ignoreRequestOutcome,
    onSuccess = ignoreRequestOutcome,
    onUnauthorized = ignoreRequestOutcome,
    onRetryableFailure = ignoreRequestOutcome,
    shouldRetryRequest = useCsrfRetryRule,
    shouldTreatAsNdjsonStream = useContentTypeForStream
  } = hooks;
  const unsafeMethods = resolveUnsafeMethods(configuredUnsafeMethods);
  const csrf = Object.freeze({
    enabled: csrfEnabledByDefault,
    sessionPath: csrfSessionPath,
    headerName: csrfHeaderName,
    tokenField: csrfTokenField,
    retryableErrorCodes: csrfRetryableErrorCodes
  });

  let csrfTokenCache = "";
  let csrfFetchPromise = null;

  function updateCsrfTokenFromPayload(data) {
    const token = String(data?.[csrf.tokenField] || "");
    if (token) {
      csrfTokenCache = token;
    }
  }

  async function fetchSessionForCsrf() {
    const signal = requestSignalWithDeadline(null, readTimeoutMs);
    const requestUrl = await resolveRequestUrl(csrf.sessionPath, {
      originalUrl: csrf.sessionPath,
      method: "GET",
      requestOptions: {
        method: "GET"
      },
      state: null,
      stream: false,
      csrfSession: true
    });
    let response;
    try {
      response = await fetchImpl(requestUrl, {
        method: "GET",
        credentials,
        signal
      });
    } catch (cause) {
      signal.throwIfAborted();
      throw buildNetworkError(cause);
    }

    const { data } = await parseJsonSafely(response, signal);
    signal.throwIfAborted();
    updateCsrfTokenFromPayload(data);

    if (!response.ok) {
      throw buildHttpError(response, data);
    }

    return data;
  }

  async function ensureCsrfToken(forceRefresh = false) {
    if (!csrf.enabled) {
      return "";
    }

    if (!forceRefresh && csrfTokenCache) {
      return csrfTokenCache;
    }

    if (!csrfFetchPromise || forceRefresh) {
      csrfFetchPromise = fetchSessionForCsrf().finally(() => {
        csrfFetchPromise = null;
      });
    }

    await csrfFetchPromise;
    return csrfTokenCache;
  }

  async function resolveRequestUrl(url, context = {}) {
    const normalizedUrl = String(url || "").trim();
    const resolved = await resolveConfiguredRequestUrl(normalizedUrl, {
      ...context,
      url: normalizedUrl
    });
    return normalizeResolvedRequestUrl(resolved, normalizedUrl);
  }

  async function maybeRetry({ response, method, state, data, stream, csrfEnabled }) {
    if (!csrfEnabled) {
      return false;
    }

    const customShouldRetry = await shouldRetryRequest({
      response,
      method,
      state,
      data,
      stream
    });
    const shouldRetry =
      customShouldRetry == null
        ? shouldRetryForCsrfFailure({
            response,
            method,
            state,
            data,
            unsafeMethods,
            retryableErrorCodes: csrf.retryableErrorCodes
          })
        : Boolean(customShouldRetry);
    if (!shouldRetry) {
      return false;
    }

    await onRetryableFailure({
      response,
      method,
      state,
      data,
      stream
    });

    csrfTokenCache = "";
    await ensureCsrfToken(true);
    state.csrfRetried = true;
    return true;
  }

  async function prepareRequestConfig(url, requestOptions, state, stream) {
    const resolvedState = resolveRequestState(state);

    const method = normalizeMethod(requestOptions.method);
    const transport = normalizeJsonApiClientTransport(requestOptions.transport);
    const {
      transport: _transport,
      query: requestQuery,
      csrf: requestCsrf,
      timeoutMs: requestTimeoutMs,
      response: requestResponse,
      ...forwardedRequestOptions
    } = requestOptions;
    const file = wantsFileResponse(requestResponse);
    if (file && stream) {
      throw new TypeError("requestStream() reads NDJSON: ask request() for a file.");
    }
    const csrfEnabled = csrf.enabled && requestCsrf !== false && !appCredentials.active;
    const requestUrl = appendRequestQueryToUrl(url, requestQuery, transport);
    const resolvedRequestUrl = await resolveRequestUrl(requestUrl, {
      originalUrl: url,
      method,
      requestOptions,
      state: resolvedState,
      stream: Boolean(stream),
      csrfSession: false
    });
    const headers =
      requestOptions.headers && typeof requestOptions.headers === "object" ? { ...requestOptions.headers } : {};

    await decorateConfiguredHeaders({
      url: resolvedRequestUrl,
      method,
      headers,
      requestOptions,
      state: resolvedState,
      stream: Boolean(stream)
    });

    if (appCredentials.active) {
      await addAppHeaders(appCredentials, headers, resolvedRequestUrl);
    }

    const config = {
      credentials: appCredentials.active ? "omit" : credentials,
      ...forwardedRequestOptions,
      method,
      headers
    };
    const ordinaryRead = !stream && ["GET", "HEAD"].includes(method);
    const timeoutMs = requestTimeoutMs ?? (ordinaryRead ? readTimeoutMs : undefined);
    if (timeoutMs !== undefined) {
      config.signal = requestSignalWithDeadline(config.signal, timeoutMs);
    }

    if (transport) {
      setHeaderIfMissing(headers, "Accept", JSON_API_CONTENT_TYPE);
    }

    if (transport && isObjectBody(config.body)) {
      setHeaderIfMissing(headers, "Content-Type", JSON_API_CONTENT_TYPE);
      config.body = encodeJsonApiResourceRequestBody(config.body, transport);
    }

    if (isObjectBody(config.body)) {
      setHeaderIfMissing(headers, "Content-Type", "application/json");
      config.body = JSON.stringify(config.body);
    }

    if (csrfEnabled && unsafeMethods.has(method) && !hasHeader(headers, csrf.headerName)) {
      const token = await ensureCsrfToken();
      if (token) {
        setHeaderIfMissing(headers, csrf.headerName, token);
      }
    }

    return {
      method,
      config,
      state: resolvedState,
      csrfEnabled,
      file,
      transport,
      url: resolvedRequestUrl
    };
  }

  async function executePreparedRequest(url, config, { method, state, file }, onNetworkFailure) {
    config.signal?.throwIfAborted();
    let response;
    try {
      response = await fetchImpl(url, config);
    } catch (cause) {
      config.signal?.throwIfAborted();
      return onNetworkFailure(cause);
    }

    if (file && response.ok) {
      // The body is the file: request() reads it as one, so it is not read as JSON here (which would use it up).
      return {
        response,
        data: {},
        contentType: String(response.headers.get("content-type") || ""),
        isJson: false,
        method,
        state
      };
    }

    const { contentType, isJson, data } = await parseJsonSafely(response, config.signal);
    config.signal?.throwIfAborted();
    updateCsrfTokenFromPayload(data);
    if (appCredentials.active && response.ok && data?.appSession) {
      await appCredentials.save(data.appSession);
    }

    return {
      response,
      data,
      contentType,
      isJson,
      method,
      state
    };
  }

  async function handleHttpFailure({
    url,
    requestUrl,
    method,
    state,
    response,
    data,
    contentType,
    isJson,
    stream,
    csrfEnabled,
    retryRequest
  }) {
    // An app's access token was refused by its own server: new tokens, then the same request once more. Another
    // site's 401 never saw the token.
    if (
      appCredentials.active &&
      Number(response.status) === 401 &&
      !state.appTokensRefreshed &&
      goesToAppServer(appCredentials, requestUrl)
    ) {
      state.appTokensRefreshed = true;
      if (await appCredentials.refresh()) {
        return retryRequest();
      }
    }
    if (
      await maybeRetry({
        response,
        method,
        state,
        data,
        stream,
        csrfEnabled
      })
    ) {
      return retryRequest();
    }

    const error = buildHttpError(response, data);
    if (Number(response.status) === 401) {
      await onUnauthorized(error);
    }

    await onFailure({
      url,
      method,
      state,
      reason: `http_${response.status}`,
      error,
      response,
      data,
      contentType,
      isJson,
      stream
    });
    throw error;
  }

  async function executeRequestLifecycle({
    url,
    requestOptions = {},
    state = null,
    stream = false,
    handleNetworkFailure,
    retryRequest
  }) {
    const requestContext = await prepareRequestConfig(url, requestOptions, state, stream);
    const {
      method,
      state: resolvedState
    } = requestContext;
    const result = await executePreparedRequest(
      requestContext.url,
      requestContext.config,
      requestContext,
      (cause) =>
        handleNetworkFailure({
          cause,
          url,
          method,
          state: resolvedState,
          stream
        })
    );

    if (!result.response.ok) {
      return {
        handled: true,
        value: await handleHttpFailure({
          url,
          requestUrl: requestContext.url,
          method,
          state: resolvedState,
          response: result.response,
          data: result.data,
          contentType: result.contentType,
          isJson: result.isJson,
          stream,
          csrfEnabled: requestContext.csrfEnabled,
          retryRequest() {
            return retryRequest(resolvedState);
          }
        })
      };
    }

    return {
      handled: false,
      value: {
        method,
        state: resolvedState,
        result,
        file: requestContext.file,
        transport: requestContext.transport
      }
    };
  }

  async function request(url, requestOptions = {}, state = null) {
    const execution = await executeRequestLifecycle({
      url,
      requestOptions,
      state,
      stream: false,
      async handleNetworkFailure({ cause, method, state: resolvedState }) {
        if (cause?.name === "AbortError") {
          throw cause;
        }
        const error = buildNetworkError(cause);
        await onFailure({
          url,
          method,
          state: resolvedState,
          reason: "network_error",
          error,
          stream: false
        });
        throw error;
      },
      retryRequest(nextState) {
        return request(url, requestOptions, nextState);
      }
    });
    if (execution.handled) {
      return execution.value;
    }

    const {
      method,
      state: resolvedState,
      result,
      file,
      transport
    } = execution.value;

    if (Number(result.response.status) === 204) {
      await onSuccess({
        url,
        method,
        state: resolvedState,
        response: result.response,
        data: null,
        rawData: null,
        contentType: result.contentType,
        isJson: result.isJson,
        stream: false
      });
      return null;
    }

    if (file) {
      const fileAnswer = await readFileResponse(result.response, result.contentType);
      await onSuccess({
        url,
        method,
        state: resolvedState,
        response: result.response,
        data: fileAnswer,
        rawData: null,
        contentType: result.contentType,
        isJson: false,
        stream: false
      });
      return fileAnswer;
    }

    let responseData = result.data;
    if (transport) {
      try {
        responseData = decodeJsonApiResourceDocument(result.data, transport);
      } catch (cause) {
        const error = buildDecodeError(cause);
        await onFailure({
          url,
          method,
          state: resolvedState,
          reason: "transport_decode_error",
          error,
          response: result.response,
          data: result.data,
          contentType: result.contentType,
          isJson: result.isJson,
          stream: false
        });
        throw error;
      }
    }

    await onSuccess({
      url,
      method,
      state: resolvedState,
      response: result.response,
      data: responseData,
      rawData: result.data,
      contentType: result.contentType,
      isJson: result.isJson,
      stream: false
    });
    return responseData;
  }

  async function requestStream(url, requestOptions = {}, handlers = {}, state = null) {
    const { onEvent = ignoreStreamEvent, onMalformedLine = ignoreMalformedLine } = handlers;
    const lineHandlers = Object.freeze({ onEvent, onMalformedLine });
    const execution = await executeRequestLifecycle({
      url,
      requestOptions,
      state,
      stream: true,
      async handleNetworkFailure({ cause, method, state: resolvedState }) {
        const aborted = String(cause?.name || "") === "AbortError";
        const reason = aborted ? "aborted" : "network_error";
        await onFailure({
          url,
          method,
          state: resolvedState,
          reason,
          error: cause,
          stream: true
        });
        if (aborted) {
          throw cause;
        }

        throw buildNetworkError(cause);
      },
      retryRequest(nextState) {
        return requestStream(url, requestOptions, handlers, nextState);
      }
    });
    if (execution.handled) {
      return execution.value;
    }

    const {
      method,
      state: resolvedState,
      result
    } = execution.value;

    try {
      let shouldParseAsNdjson = result.contentType.includes(DEFAULT_NDJSON_CONTENT_TYPE);
      if (!shouldParseAsNdjson) {
        shouldParseAsNdjson = Boolean(
          await shouldTreatAsNdjsonStream({
            url,
            method,
            state: resolvedState,
            contentType: result.contentType,
            isJson: result.isJson,
            data: result.data,
            response: result.response
          })
        );
      }

      if (shouldParseAsNdjson) {
        await readNdjsonStream(result.response, lineHandlers);
      } else if (Object.keys(result.data).length > 0) {
        lineHandlers.onEvent(result.data);
      } else {
        await readNdjsonText(result.response, lineHandlers);
      }
    } catch (error) {
      await onFailure({
        url,
        method,
        state: resolvedState,
        reason: "stream_error",
        error,
        response: result.response,
        data: result.data,
        contentType: result.contentType,
        isJson: result.isJson,
        stream: true
      });
      throw error;
    }

    await onSuccess({
      url,
      method,
      state: resolvedState,
      response: result.response,
      data: result.data,
      contentType: result.contentType,
      isJson: result.isJson,
      stream: true
    });
  }

  function clearCsrfTokenCache() {
    csrfTokenCache = "";
  }

  return Object.freeze({
    request,
    requestStream,
    ensureCsrfToken,
    clearCsrfTokenCache
  });
}

export {
  NO_APP_CREDENTIALS,
  appFetch,
  appRequestHeaders,
  configureAppCredentials,
  createHttpClient,
  refreshAppCredentials,
  signOutAppCredentials
};
