// The most windows the process keeps at once; past it, the oldest is forgotten first.
const WINDOW_LIMIT = 5000;

/**
 * Routes' rate-limit counts kept in this process alone: the `runtime.http.rate-limits` default when no package
 * provides a shared store, so each server of an application counts only the requests it receives. Each bucket counts
 * its hits in a fixed window that starts with its first hit. Windows are kept in the order they started; each new one
 * first forgets the windows at the front that have ended, and the oldest while the process holds WINDOW_LIMIT.
 * @param {{ now?: () => number }} [options]
 */
function createProcessRateLimits({ now = () => Date.now() } = {}) {
  /** @type {Map<string, { hits: number, endsAt: number }>} */
  const windows = new Map();

  function forgetEndedWindows(current) {
    for (const [bucket, window] of windows) {
      if (window.endsAt > current && windows.size < WINDOW_LIMIT) {
        return;
      }
      windows.delete(bucket);
    }
  }

  /**
   * Counts one hit on `bucket` in its window, starting a window of `windowMs` when it has none or its last one ended.
   * @param {string} bucket
   * @param {number} windowMs
   * @returns {Promise<import("../types.js").RateLimitHit>}
   */
  async function hit(bucket, windowMs) {
    const current = now();
    const window = windows.get(bucket);
    if (window && window.endsAt > current) {
      window.hits += 1;
      return Object.freeze({
        hits: window.hits,
        ttlMs: window.endsAt - current
      });
    }
    windows.delete(bucket);
    forgetEndedWindows(current);
    windows.set(bucket, { hits: 1, endsAt: current + windowMs });
    return Object.freeze({
      hits: 1,
      ttlMs: windowMs
    });
  }

  return Object.freeze({ hit });
}

export { createProcessRateLimits };
