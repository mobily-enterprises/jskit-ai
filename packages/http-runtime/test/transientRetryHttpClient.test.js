import assert from "node:assert/strict";
import test from "node:test";

import { shouldRetryTransientQueryFailure } from "@jskit-ai/kernel/shared/support";

import { createTransientRetryHttpClient } from "../src/client/index.js";

function mockResponse({ status = 200, data = {}, contentType = "application/json; charset=utf-8", text = "" } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return String(name || "").toLowerCase() === "content-type" ? contentType : "";
      }
    },
    async json() {
      return data;
    },
    async text() {
      return text;
    }
  };
}

async function withImmediateTimers(executor) {
  const originalSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (handler, _delay, ...args) => {
    if (typeof handler === "function") {
      handler(...args);
    }
    return 0;
  };

  try {
    return await executor();
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
}

test("createTransientRetryHttpClient retries transient GET request failures", async () => {
  await withImmediateTimers(async () => {
    let callCount = 0;
    const client = createTransientRetryHttpClient({
      fetchImpl: async () => {
        callCount += 1;
        if (callCount < 3) {
          return mockResponse({
            status: 503,
            data: {
              error: "temporarily unavailable"
            }
          });
        }

        return mockResponse({
          data: {
            ok: true
          }
        });
      }
    });

    const payload = await client.request("/api/demo", {
      method: "GET"
    });

    assert.deepEqual(payload, { ok: true });
    assert.equal(callCount, 3);
  });
});

test("createTransientRetryHttpClient marks a safe read whose retries it spent so queries do not repeat them", async () => {
  await withImmediateTimers(async () => {
    const calls = [];
    const client = createTransientRetryHttpClient({
      fetchImpl: async (url, options) => {
        if (url === "/api/session") {
          return mockResponse({ data: { csrfToken: "csrf-1" } });
        }
        calls.push(options.method);
        return mockResponse({ status: 503, data: { error: "temporarily unavailable" } });
      }
    });

    const read = await client.request("/api/demo", { method: "GET" }).catch((error) => error);
    assert.equal(read.status, 503);
    assert.equal(shouldRetryTransientQueryFailure(0, read), false);
    const write = await client.request("/api/demo", { method: "POST" }).catch((error) => error);
    assert.equal(write.status, 503);
    assert.equal(shouldRetryTransientQueryFailure(0, write), true, "A request the client never retried keeps query retries");
    assert.deepEqual(calls, ["GET", "GET", "GET", "POST"]);
  });
});

test("createTransientRetryHttpClient resolves request urls before fetch", async () => {
  const calls = [];
  const client = createTransientRetryHttpClient({
    csrf: {
      enabled: false
    },
    resolveRequestUrl(url) {
      return url.replace(/^\/api\//u, "/api/app/acme/");
    },
    fetchImpl: async (url, options) => {
      calls.push([url, options]);
      return mockResponse({
        data: {
          ok: true
        }
      });
    }
  });

  const payload = await client.request("/api/chat/sessions", {
    method: "GET"
  });

  assert.deepEqual(payload, { ok: true });
  assert.equal(calls[0][0], "/api/app/acme/chat/sessions");
});

test("createTransientRetryHttpClient does not retry unsafe transient failures", async () => {
  await withImmediateTimers(async () => {
    let callCount = 0;
    const client = createTransientRetryHttpClient({
      fetchImpl: async (url) => {
        callCount += 1;
        if (url === "/api/session") {
          return mockResponse({
            data: {
              csrfToken: "csrf-1"
            }
          });
        }

        return mockResponse({
          status: 503,
          data: {
            error: "temporarily unavailable"
          }
        });
      }
    });

    await assert.rejects(
      client.request("/api/demo", {
        method: "POST",
        body: {
          ok: true
        }
      }),
      (error) => {
        assert.equal(error?.status, 503);
        return true;
      }
    );

    assert.equal(callCount, 2);
  });
});

test("createTransientRetryHttpClient retries transient GET stream failures", async () => {
  await withImmediateTimers(async () => {
    let callCount = 0;
    const client = createTransientRetryHttpClient({
      fetchImpl: async () => {
        callCount += 1;
        if (callCount === 1) {
          return mockResponse({
            status: 503,
            data: {
              error: "temporarily unavailable"
            }
          });
        }

        return mockResponse({
          contentType: "text/plain; charset=utf-8",
          text: ""
        });
      }
    });

    await client.requestStream("/api/demo-stream", {
      method: "GET"
    });

    assert.equal(callCount, 2);
  });
});

for (const phase of ["before request", "waiting for headers", "reading body", "retry delay"]) {
  test(`request cancellation during ${phase} rejects without starting another fetch`, async () => {
    await withImmediateTimers(async () => {
      const controller = new AbortController();
      const reason = new DOMException("Read superseded", "AbortError");
      let callCount = 0;
      const client = createTransientRetryHttpClient({
        fetchImpl: async (_url, { signal }) => {
          callCount += 1;
          if (phase === "before request") signal.throwIfAborted();
          if (phase === "waiting for headers") {
            controller.abort(reason);
            signal.throwIfAborted();
          }
          if (phase === "reading body") {
            return {
              ...mockResponse(),
              async json() {
                controller.abort(reason);
                signal.throwIfAborted();
              }
            };
          }
          return mockResponse({ status: 503 });
        }
      });
      const immediateTimer = globalThis.setTimeout;
      if (phase === "before request") controller.abort(reason);
      if (phase === "retry delay") {
        globalThis.setTimeout = (handler, delay, ...args) => {
          controller.abort(reason);
          return immediateTimer(handler, delay, ...args);
        };
      }
      await assert.rejects(client.request("/api/cancellation", { signal: controller.signal }),
        (error) => error === reason);
      assert.equal(callCount, phase === "before request" ? 0 : 1);
    });
  });
}

for (const phase of ["headers", "body"]) {
  test(`default read deadline during ${phase} rejects without a caller signal or another fetch`, async (t) => {
    await withImmediateTimers(async () => {
      const deadline = new AbortController();
      const reason = new DOMException("Read timed out", "TimeoutError");
      t.mock.method(AbortSignal, "timeout", () => deadline.signal);
      let callCount = 0;
      const client = createTransientRetryHttpClient({
        fetchImpl: async () => {
          callCount += 1;
          if (phase === "headers") {
            deadline.abort(reason);
            throw reason;
          }
          return {
            ...mockResponse(),
            async json() {
              deadline.abort(reason);
              throw new DOMException("Body read aborted", "AbortError");
            }
          };
        }
      });
      await assert.rejects(client.request("/api/forgotten-read"), (error) => error === reason);
      assert.equal(callCount, 1);
    });
  });
}

test("createTransientRetryHttpClient exposes no request path that bypasses transient retry", async () => {
  const client = createTransientRetryHttpClient({ fetchImpl: async () => mockResponse() });

  assert.deepEqual(Object.keys(client).sort(), [
    "clearCsrfTokenCache",
    "ensureCsrfToken",
    "request",
    "requestStream"
  ]);
});

test("createTransientRetryHttpClient does not retry a read whose answer cannot be decoded, nor a statusless failure", async () => {
  await withImmediateTimers(async () => {
    let callCount = 0;
    const client = createTransientRetryHttpClient({
      fetchImpl: async () => {
        callCount += 1;
        return mockResponse({
          contentType: "application/vnd.api+json",
          data: { data: { type: "user-settings", id: "2", attributes: { name: "ddd" } } }
        });
      }
    });

    await assert.rejects(
      client.request("/api/contacts/2", {
        method: "GET",
        transport: { kind: "jsonapi-resource", responseType: "contacts", responseKind: "record" }
      }),
      (error) => {
        assert.equal(error?.message, "JSON:API response decoding failed.");
        return true;
      }
    );
    assert.equal(callCount, 1, "a 200 that cannot decode fails the same way every time");

    callCount = 0;
    const hookFailure = new TypeError("onSuccess hook bug");
    const hooked = createTransientRetryHttpClient({
      fetchImpl: async () => {
        callCount += 1;
        return mockResponse({ data: { ok: true } });
      },
      hooks: {
        onSuccess() {
          throw hookFailure;
        }
      }
    });
    await assert.rejects(hooked.request("/api/demo"), (error) => error === hookFailure);
    assert.equal(callCount, 1, "a programming error is not a network failure");
  });
});

test("createTransientRetryHttpClient still retries a read whose fetch rejected", async () => {
  await withImmediateTimers(async () => {
    let callCount = 0;
    const client = createTransientRetryHttpClient({
      fetchImpl: async () => {
        callCount += 1;
        if (callCount < 3) {
          throw new TypeError("Failed to fetch");
        }
        return mockResponse({ data: { ok: true } });
      }
    });

    assert.deepEqual(await client.request("/api/demo"), { ok: true });
    assert.equal(callCount, 3);
  });
});

test("createTransientRetryHttpClient does not replay a stream's delivered events after it fails mid-body", async () => {
  await withImmediateTimers(async () => {
    const encoder = new TextEncoder();
    let callCount = 0;
    const client = createTransientRetryHttpClient({
      fetchImpl: async () => {
        callCount += 1;
        let reads = 0;
        return {
          ...mockResponse({ contentType: "application/x-ndjson" }),
          body: {
            getReader() {
              return {
                async read() {
                  reads += 1;
                  if (reads === 1) {
                    return { value: encoder.encode('{"n":1}\n'), done: false };
                  }
                  throw new TypeError("network");
                }
              };
            }
          }
        };
      }
    });

    const events = [];
    await assert.rejects(
      client.requestStream("/api/demo-stream", { method: "GET" }, { onEvent: (event) => events.push(event) }),
      (error) => error instanceof TypeError && error.message === "network"
    );
    assert.deepEqual(events, [{ n: 1 }]);
    assert.equal(callCount, 1);

    // An onEvent that fails with another request's network failure (a retryable shape) still is not sent again.
    callCount = 0;
    const nested = createTransientRetryHttpClient({
      fetchImpl: async () => {
        callCount += 1;
        return mockResponse({ contentType: "application/x-ndjson", text: '{"n":2}\n' });
      }
    });
    const nestedFailure = Object.assign(new Error("Network request failed."), {
      status: 0,
      messageCode: "http.request.networkFailed"
    });
    const delivered = [];
    await assert.rejects(
      nested.requestStream("/api/demo-stream", { method: "GET" }, {
        onEvent(event) {
          delivered.push(event);
          throw nestedFailure;
        }
      }),
      (error) => error === nestedFailure
    );
    assert.deepEqual(delivered, [{ n: 2 }]);
    assert.equal(callCount, 1, "a delivered event is never delivered again");
  });
});
