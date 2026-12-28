import assert from "node:assert/strict";
import test from "node:test";
import { createBootstrapPayloadHandlerRegistry } from "../src/client/bootstrap/bootstrapPayloadHandlerRegistry.js";
import { createShellBootstrapRuntime } from "../src/client/runtime/bootstrapRuntime.js";
import { silentLogger } from "@jskit-ai/kernel/shared/support/silentLogger";

function createPlacementRuntime(initialContext = {}) {
  let context = Object.freeze({ ...initialContext });
  const listeners = new Set();

  return {
    getContext() {
      return context;
    },
    setContext(value = {}, { replace = false } = {}) {
      const next = value && typeof value === "object" ? { ...value } : {};
      context = Object.freeze(replace ? next : { ...context, ...next });
      for (const listener of listeners) {
        listener({
          type: "context.updated"
        });
      }
      return context;
    },
    subscribe(listener) {
      if (typeof listener === "function") {
        listeners.add(listener);
      }
      return () => {
        listeners.delete(listener);
      };
    }
  };
}

test("shell bootstrap runtime refreshes /api/bootstrap on init and applies registered handlers", async () => {
  const placementRuntime = createPlacementRuntime({
    auth: {}
  });
  const payloads = [
    {
      surfaceAccess: {
        consoleowner: false
      }
    },
    {
      surfaceAccess: {
        consoleowner: true
      }
    }
  ];
  const calls = [];
  const observedRequests = [];
  const observedResolveMeta = [];
  const handlers = createBootstrapPayloadHandlerRegistry();
  handlers.register(Object.freeze({
      handlerId: "test.bootstrap.request",
      order: -10,
      resolveBootstrapRequest() {
        return {
          query: {
            workspaceSlug: "acme"
          },
          meta: {
            path: "/w/acme/dashboard"
          }
        };
      },
      applyBootstrapPayload({ request }) {
        observedRequests.push(request);
      }
    }));
  handlers.register(Object.freeze({
      handlerId: "test.bootstrap.request-meta",
      order: -5,
      resolveBootstrapRequest({ request }) {
        observedResolveMeta.push(request?.meta?.path || "");
        return {};
      },
      applyBootstrapPayload() {}
    }));
  handlers.register(Object.freeze({
      handlerId: "test.bootstrap.surfaceAccess",
      order: 0,
      applyBootstrapPayload({ payload, placementRuntime: targetRuntime }) {
        targetRuntime.setContext({
          surfaceAccess: payload.surfaceAccess || {}
        });
      }
    }));

  const runtime = createShellBootstrapRuntime({
    handlers,
    placementRuntime,
    fetchImplementation: async (url) => {
      calls.push(String(url || ""));
      const payload = payloads.shift() || {};
      return {
        ok: true,
        async json() {
          return payload;
        }
      };
    },
    logger: silentLogger
  });

  await runtime.initialize();
  assert.deepEqual(placementRuntime.getContext().surfaceAccess, {
    consoleowner: false
  });
  await runtime.refresh("manual");
  assert.deepEqual(calls, ["/api/bootstrap?workspaceSlug=acme", "/api/bootstrap?workspaceSlug=acme"]);
  assert.deepEqual(observedResolveMeta, ["/w/acme/dashboard", "/w/acme/dashboard"]);
  assert.deepEqual(observedRequests, [
    {
      path: "/api/bootstrap",
      query: {
        workspaceSlug: "acme"
      },
      meta: {
        path: "/w/acme/dashboard"
      }
    },
    {
      path: "/api/bootstrap",
      query: {
        workspaceSlug: "acme"
      },
      meta: {
        path: "/w/acme/dashboard"
      }
    }
  ]);
  assert.deepEqual(placementRuntime.getContext().surfaceAccess, {
    consoleowner: true
  });
});

test("shell bootstrap runtime reports a failing payload handler and keeps refreshing afterwards", async () => {
  const placementRuntime = createPlacementRuntime({});
  const calls = [];
  const handledErrors = [];
  const reported = [];
  let failNextApply = true;
  let failNextResolve = false;
  const handlers = createBootstrapPayloadHandlerRegistry();
  handlers.register(Object.freeze({
    handlerId: "test.bootstrap.flaky",
    order: 0,
    resolveBootstrapRequest() {
      if (failNextResolve) {
        failNextResolve = false;
        throw new Error("resolve failed");
      }
      return {};
    },
    applyBootstrapPayload() {
      if (failNextApply) {
        failNextApply = false;
        throw new Error("apply failed");
      }
    },
    handleBootstrapError({ error, request }) {
      handledErrors.push({ message: error.message, path: request.path });
    }
  }));

  const runtime = createShellBootstrapRuntime({
    handlers,
    placementRuntime,
    requestRecoveryRuntime: {
      report(error, options) {
        reported.push({ message: error.message, source: options.source });
      }
    },
    logger: { warn() {}, info() {}, error() {}, debug() {} },
    fetchImplementation: async (url) => {
      calls.push(String(url || ""));
      return {
        ok: true,
        async json() {
          return { ok: true };
        }
      };
    }
  });

  assert.equal(await runtime.refresh("manual"), null);
  assert.deepEqual(handledErrors, [{ message: "apply failed", path: "/api/bootstrap" }]);
  assert.deepEqual(reported, [{ message: "apply failed", source: "shell-web.bootstrap" }]);

  failNextResolve = true;
  assert.equal(await runtime.refresh("manual"), null);
  assert.deepEqual(handledErrors[1], { message: "resolve failed", path: "/api/bootstrap" });

  assert.deepEqual(await runtime.refresh("manual"), { ok: true });
  assert.deepEqual(calls, ["/api/bootstrap", "/api/bootstrap"]);
});

test("shell bootstrap runtime queue recovers after a refresh rejects", async () => {
  const handlers = createBootstrapPayloadHandlerRegistry();
  let failErrorHandler = true;
  handlers.register(Object.freeze({
    handlerId: "test.bootstrap.error-handler",
    order: 0,
    applyBootstrapPayload() {},
    handleBootstrapError() {
      if (failErrorHandler) {
        failErrorHandler = false;
        throw new Error("error handler failed");
      }
    }
  }));
  let fail = true;
  const runtime = createShellBootstrapRuntime({
    handlers,
    placementRuntime: createPlacementRuntime({}),
    logger: { warn() {}, info() {}, error() {}, debug() {} },
    fetchImplementation: async () => {
      if (fail) {
        fail = false;
        return { ok: false, status: 503 };
      }
      return {
        ok: true,
        async json() {
          return { recovered: true };
        }
      };
    }
  });

  await assert.rejects(runtime.refresh("manual"), /error handler failed/);
  assert.deepEqual(await runtime.refresh("manual"), { recovered: true });
});

test("shell bootstrap runtime runs one refresh and lets every later caller share one waiting refresh", async () => {
  const handlers = createBootstrapPayloadHandlerRegistry();
  const placementRuntime = createPlacementRuntime({ step: "first" });
  const appliedReasons = [];
  handlers.register(Object.freeze({
    handlerId: "test.bootstrap.coalesce",
    order: 0,
    resolveBootstrapRequest({ placementRuntime: runtimePlacement }) {
      return { query: { step: runtimePlacement.getContext().step } };
    },
    applyBootstrapPayload({ reason }) {
      appliedReasons.push(reason);
    },
    handleBootstrapError() {}
  }));
  const fetched = [];
  let releaseFirst = () => {};
  const firstHeld = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const runtime = createShellBootstrapRuntime({
    handlers,
    placementRuntime,
    logger: silentLogger,
    fetchImplementation: async (url) => {
      fetched.push(url);
      if (fetched.length === 1) {
        await firstHeld;
      }
      return {
        ok: true,
        async json() {
          return { url };
        }
      };
    }
  });

  const first = runtime.refresh("init");
  const waiting = [runtime.refresh("auth.state"), runtime.refresh("realtime"), runtime.refresh("route")];
  await new Promise((resolve) => setTimeout(resolve, 0));
  placementRuntime.setContext({ step: "second" });
  releaseFirst();

  assert.deepEqual(await first, { url: "/api/bootstrap?step=first" });
  for (const result of await Promise.all(waiting)) {
    assert.deepEqual(result, { url: "/api/bootstrap?step=second" });
  }
  assert.deepEqual(fetched, ["/api/bootstrap?step=first", "/api/bootstrap?step=second"]);
  assert.deepEqual(appliedReasons, ["init", "auth.state"]);

  assert.deepEqual(await runtime.refresh("manual"), { url: "/api/bootstrap?step=second" });
  assert.equal(fetched.length, 3);
});

test("a bootstrap payload handler that cannot run is refused when it registers, not at bootstrap", () => {
  const handlers = createBootstrapPayloadHandlerRegistry();
  assert.throws(() => handlers.register({ handlerId: "test.no-apply" }), {
    name: "TypeError",
    message: /"test\.no-apply" needs an applyBootstrapPayload function/
  });
  assert.throws(
    () => handlers.register({ handlerId: "test.bad-request", applyBootstrapPayload() {}, resolveBootstrapRequest: "path" }),
    { name: "TypeError", message: /"test\.bad-request".*resolveBootstrapRequest must be a function/ }
  );
  assert.throws(
    () => handlers.register({ handlerId: "test.bad-error", applyBootstrapPayload() {}, handleBootstrapError: {} }),
    { name: "TypeError", message: /"test\.bad-error".*handleBootstrapError must be a function/ }
  );
  assert.throws(() => handlers.register({ handlerId: "  ", applyBootstrapPayload() {} }), {
    name: "TypeError",
    message: "Bootstrap payload handlers require handlerId."
  });
  assert.deepEqual(handlers.list(), []);

  handlers.register({ handlerId: "test.first", applyBootstrapPayload() {} });
  assert.throws(() => handlers.register({ handlerId: " test.first ", order: -1, applyBootstrapPayload() {} }), {
    message: 'Bootstrap payload handler "test.first" is duplicated.'
  });
  assert.deepEqual(handlers.list().map((handler) => [handler.handlerId, handler.order]), [["test.first", 0]]);
});

test("an unnamed function handler is refused with what to pass instead, not reported as a duplicate", () => {
  const handlers = createBootstrapPayloadHandlerRegistry();
  assert.throws(() => handlers.register(() => {}), {
    name: "TypeError",
    message: /unnamed.*\{ handlerId, applyBootstrapPayload \}/
  });
  function applyNamedPayload() {}
  handlers.register(applyNamedPayload);
  assert.deepEqual(handlers.list().map((handler) => handler.handlerId), ["applyNamedPayload"]);
});
