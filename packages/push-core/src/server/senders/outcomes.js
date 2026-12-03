// What one send to one device came to. "gone" forgets the device; "throttled" pauses its sender until retryAfterMs.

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

export { GONE, SENT, failed, throttled };
