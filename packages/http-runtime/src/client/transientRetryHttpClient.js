import { createHttpClient } from "../shared/clientRuntime/client.js";
import { TRANSPORT_DECODE_ERROR_CODE } from "../shared/clientRuntime/errors.js";
import {
  isTransientQueryError,
  markTransientRetriesSpent,
  transientQueryRetryDelay
} from "@jskit-ai/kernel/shared/support";

const SAFE_RETRY_METHODS = Object.freeze(new Set(["GET", "HEAD"]));
const MAX_TRANSIENT_HTTP_RETRIES = 2;

function sleep(delayMs) {
  return new Promise((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

function retriesTransientHttpFailure(error, method) {
  if (error?.name === "AbortError" || error?.name === "TimeoutError") {
    return false;
  }
  if (!SAFE_RETRY_METHODS.has(String(method || "GET").toUpperCase())) {
    return false;
  }
  return isTransportFailure(error) && isTransientQueryError(error);
}

/**
 * Whether the request failed on its way: an HTTP status the server or a proxy answered (502, 503, 504 are the
 * transient ones), or the client's network failure for a fetch that rejected (status 0). An answer that arrived but
 * cannot be decoded, and any error without a status (a hook's or a stream handler's own exception, a refused
 * option), fail the same way every time, so they are not retried.
 */
function isTransportFailure(error) {
  if (error == null || typeof error !== "object" || !Object.prototype.hasOwnProperty.call(error, "status")) {
    return false;
  }
  const status = Number(error.status);
  if (!Number.isInteger(status)) {
    return false;
  }
  if (status === 0) {
    return error.messageCode === "http.request.networkFailed" && error.code !== TRANSPORT_DECODE_ERROR_CODE;
  }
  return true;
}

async function requestWithTransientRetry(executor, method, signal, mayRetry = () => true) {
  let attemptIndex = 0;

  while (true) {
    signal?.throwIfAborted();
    try {
      return await executor();
    } catch (error) {
      signal?.throwIfAborted();
      if (!mayRetry() || !retriesTransientHttpFailure(error, method)) {
        throw error;
      }
      if (attemptIndex >= MAX_TRANSIENT_HTTP_RETRIES) {
        // This layer owns the retries of a safe request; a query must not repeat them.
        throw markTransientRetriesSpent(error);
      }
      attemptIndex += 1;
      await sleep(transientQueryRetryDelay(attemptIndex));
    }
  }
}

/**
 * An HTTP client whose every request retries transient failures of safe methods.
 * @param {import("./types.js").HttpClientOptions} [options]
 */
function createTransientRetryHttpClient(options) {
  const baseHttpClient = createHttpClient(options);

  function request(url, requestOptions = {}, state = null) {
    const method = String(requestOptions.method || "GET").toUpperCase();
    return requestWithTransientRetry(
      () => baseHttpClient.request(url, requestOptions, state),
      method,
      requestOptions.signal
    );
  }

  function requestStream(url, requestOptions = {}, handlers = {}, state = null) {
    const method = String(requestOptions.method || "GET").toUpperCase();
    // Events reach the caller as they arrive: once one has, sending the request again would deliver it again.
    let delivered = false;
    const { onEvent } = handlers;
    const trackedHandlers =
      typeof onEvent === "function"
        ? {
            ...handlers,
            onEvent(payload) {
              delivered = true;
              return onEvent(payload);
            }
          }
        : handlers;
    return requestWithTransientRetry(
      () => baseHttpClient.requestStream(url, requestOptions, trackedHandlers, state),
      method,
      requestOptions.signal,
      () => !delivered
    );
  }

  return Object.freeze({
    request,
    requestStream,
    ensureCsrfToken: baseHttpClient.ensureCsrfToken,
    clearCsrfTokenCache: baseHttpClient.clearCsrfTokenCache
  });
}

export { createTransientRetryHttpClient };
