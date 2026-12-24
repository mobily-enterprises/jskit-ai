// What one send to one device came to. "gone" forgets the device; "throttled" pauses its sender until retryAfterMs.

// How long one request to a push service may take before the send fails: a stalled service never holds a send.
const SEND_TIMEOUT_MS = 10_000;

const SENT = Object.freeze({ status: "sent" });
const GONE = Object.freeze({ status: "gone" });

/** @param {string} reason */
function failed(reason) {
  return Object.freeze({ status: "failed", reason });
}

/**
 * A 429 or 503 answer's wait: its Retry-After, in seconds or as a date, else a minute.
 * @param {string | null | undefined} retryAfter
 * @param {number} now
 */
function throttled(retryAfter, now) {
  const text = String(retryAfter || "").trim();
  const seconds = /^\d+$/u.test(text) ? Number(text) * 1000 : Date.parse(text) - now;
  return Object.freeze({ status: "throttled", retryAfterMs: Number.isFinite(seconds) && seconds > 0 ? seconds : 60_000 });
}

/**
 * A send's outcome, or "failed" when its request ran past its time limit (an error named TimeoutError, as
 * AbortSignal.timeout's and the APNs transport's are); any other error is thrown on.
 * @param {string} service The service's name, for the reason.
 * @param {number} timeoutMs
 * @param {() => Promise<{ status: string }>} sending
 */
async function failedAfterTimeout(service, timeoutMs, sending) {
  try {
    return await sending();
  } catch (error) {
    if (error?.name !== "TimeoutError") throw error;
    return failed(`${service} did not answer within ${timeoutMs} ms`);
  }
}

export { GONE, SEND_TIMEOUT_MS, SENT, failed, failedAfterTimeout, throttled };
