import assert from "node:assert/strict";

/**
 * Holds the provider's request timeout for the rest of the test: AbortSignal.timeout(duration) returns a signal the
 * test aborts with fire(), with the TimeoutError AbortSignal.timeout gives, and every other duration gets the real
 * timeout signal. assertCreated() asserts the provider asked for that duration.
 * @param {import("node:test").TestContext} t
 * @param {number} duration the provider's requestTimeoutMs
 */
function holdProviderTimeout(t, duration) {
  const timeouts = [], timer = new AbortController(), timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (requested) => {
    timeouts.push(requested);
    return requested === duration ? timer.signal : timeout(requested);
  });
  return {
    fire() {
      timer.abort(new DOMException("The operation timed out.", "TimeoutError"));
    },
    assertCreated() {
      assert.ok(timeouts.includes(duration), `timeouts created: ${timeouts}`);
    }
  };
}

export { holdProviderTimeout };
