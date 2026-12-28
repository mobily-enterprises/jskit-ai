import assert from "node:assert/strict";
import test from "node:test";
import { createRenderer, defineComponent } from "vue";
import { SHELL_WEB_PLACEMENT_RUNTIME_KEY } from "@jskit-ai/shell-web/client/placement";
import { addSignOutStep, createSignOutAction, performSignOutRequest, useSignOut } from "../src/client/runtime/useSignOut.js";

function createJsonResponse(payload = {}, { status = 200 } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return String(name || "").toLowerCase() === "content-type" ? "application/json" : null;
      }
    },
    async json() {
      return payload;
    },
    async text() {
      return JSON.stringify(payload);
    }
  };
}

test("createSignOutAction clears the session cleanly and routes back to login with returnTo", async () => {
  const fetchCalls = [];
  const goToEntryCalls = [];
  const originalFetch = globalThis.fetch;
  let sessionReads = 0;

  globalThis.fetch = async (url, options = {}) => {
    fetchCalls.push({
      url,
      method: String(options.method || "GET").toUpperCase()
    });

    const normalizedUrl = String(url || "");
    const normalizedMethod = String(options.method || "GET").toUpperCase();

    if (normalizedUrl === "/api/session" && normalizedMethod === "GET") {
      sessionReads += 1;
      return createJsonResponse(
        sessionReads === 1
          ? { authenticated: true, csrfToken: "csrf-a" }
          : { authenticated: false, csrfToken: "csrf-b" }
      );
    }

    if (normalizedUrl === "/api/logout" && normalizedMethod === "POST") {
      return createJsonResponse({ ok: true });
    }

    throw new Error(`Unexpected fetch call: ${normalizedMethod} ${normalizedUrl}`);
  };

  try {
    const authGuardRuntime = {
      async initialize() {
        return {
          authenticated: false
        };
      },
      async refresh() {
        return {
          authenticated: false
        };
      },
      getState() {
        return {
          authenticated: false
        };
      }
    };

    const signOut = createSignOutAction({
      currentSurface: {
        value: "/w/acme/workouts/2026-05-07"
      },
      goToEntry: async ({ resolvedRoute }) => {
        goToEntryCalls.push(resolvedRoute);
      },
      authGuardRuntime
    });

    await signOut();

    assert.deepEqual(fetchCalls, [
      { url: "/api/session", method: "GET" },
      { url: "/api/logout", method: "POST" },
      { url: "/api/session", method: "GET" }
    ]);
    assert.deepEqual(goToEntryCalls, [
      "/auth/login?returnTo=%2Fw%2Facme%2Fworkouts%2F2026-05-07"
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a sign-out runs each added step first, while the session holds, and a failing step stops it", async (t) => {
  const order = [];
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    order.push(`${String(options.method || "GET").toUpperCase()} ${url}`);
    return createJsonResponse(String(url) === "/api/session" ? { authenticated: false, csrfToken: "c" } : { ok: true });
  });
  const authGuardRuntime = { async refresh() { return { authenticated: false }; } };
  let fail = true;
  const remove = addSignOutStep(async () => {
    order.push("step");
    if (fail) throw new Error("offline");
  });
  t.after(remove);

  await assert.rejects(performSignOutRequest({ authGuardRuntime }), /offline/u);
  assert.deepEqual(order, ["step"], "nothing signs out while a step fails");
  fail = false;
  await performSignOutRequest({ authGuardRuntime });
  assert.deepEqual(order, ["step", "step", "GET /api/session", "POST /api/logout", "GET /api/session"]);
  remove();
  order.length = 0;
  await performSignOutRequest({ authGuardRuntime });
  assert.deepEqual(order, ["GET /api/session", "POST /api/logout", "GET /api/session"], "a removed step no longer runs");
});

test("a sign-out that fails rejects with its reason, so the person is told, and goes nowhere", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) =>
    createJsonResponse(String(url) === "/api/session" ? { authenticated: false, csrfToken: "c" } : { ok: true }));
  const destinations = [];
  const signOut = createSignOutAction({
    goToEntry: async ({ resolvedRoute }) => destinations.push(resolvedRoute),
    // The server session still holds after the request.
    authGuardRuntime: { async refresh() { return { authenticated: true }; } }
  });

  await assert.rejects(signOut(), { message: "Sign out did not complete because the session is still authenticated." });
  assert.deepEqual(destinations, []);

  const remove = addSignOutStep(async () => {
    throw new Error("offline");
  });
  t.after(remove);
  await assert.rejects(signOut(), /offline/u);
  assert.deepEqual(destinations, []);
});

// The sign-out reads the session up to four times, 120 ms apart, until the server has ended it.
async function signOutOnFakeClock(t, sessions) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const order = [];
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    order.push(`${String(options.method || "GET").toUpperCase()} ${url}`);
    if (String(url) !== "/api/session") return createJsonResponse({ ok: true });
    return createJsonResponse({ authenticated: sessions.shift() ?? true, csrfToken: "c" });
  });
  let outcome = null;
  const done = performSignOutRequest({ authGuardRuntime: { async refresh() { return { authenticated: false }; } } }).then(
    (value) => { outcome = { value }; },
    (error) => { outcome = { error }; }
  );
  for (let turn = 0; turn < 10 && !outcome; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(120);
  }
  await done;
  return { order, outcome };
}

test("a sign-out whose server session still holds after every read is refused with the reason", async (t) => {
  const { order, outcome } = await signOutOnFakeClock(t, [true]);

  assert.equal(outcome.error?.message, "Logout did not terminate the server session.");
  assert.deepEqual(order, ["GET /api/session", "POST /api/logout", ...Array(4).fill("GET /api/session")]);
});

test("a sign-out from a session that was never signed in resolves, whatever the reads after it say", async (t) => {
  const { order, outcome } = await signOutOnFakeClock(t, [false]);

  assert.deepEqual(outcome, { value: { authenticated: false } });
  assert.deepEqual(order, ["GET /api/session", "POST /api/logout", ...Array(4).fill("GET /api/session")]);
});

test("a sign-out keeps an absolute returnTo on an allowed origin and drops one on any other", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) =>
    createJsonResponse(String(url) === "/api/session" ? { authenticated: false, csrfToken: "c" } : { ok: true }));
  const authGuardRuntime = { async refresh() { return { authenticated: false }; } };
  const destinations = [];
  const goToEntry = async ({ resolvedRoute }) => destinations.push(resolvedRoute);
  const resolveAllowedOrigins = () => ["https://app.example.com", "https://admin.example.com"];

  await createSignOutAction({
    goToEntry,
    authGuardRuntime,
    resolveAllowedOrigins,
    returnTo: "https://admin.example.com/w/acme/settings?tab=team"
  })();
  await createSignOutAction({
    goToEntry,
    authGuardRuntime,
    resolveAllowedOrigins,
    returnTo: "https://evil.example.net/phish"
  })();

  assert.deepEqual(destinations, [
    `/auth/login?${new URLSearchParams({ returnTo: "https://admin.example.com/w/acme/settings?tab=team" })}`,
    "/auth/login?returnTo=%2F"
  ]);
});

function node(type) {
  return { type, children: [], parent: null };
}

const renderer = createRenderer({
  createElement: node,
  createText: () => node("text"),
  createComment: () => node("comment"),
  setText() {},
  setElementText() {},
  patchProp() {},
  parentNode: (item) => item.parent,
  nextSibling: () => null,
  insert(item, parent) {
    item.parent = parent;
    parent.children.push(item);
  },
  remove(item) {
    item.parent?.children.splice(item.parent.children.indexOf(item), 1);
  }
});

test("useSignOut keeps an absolute returnTo on a surface's origin from the placement context, and drops one on any other", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) =>
    createJsonResponse(String(url) === "/api/session" ? { authenticated: false, csrfToken: "c" } : { ok: true }));
  const placementContext = Object.freeze({
    surfaceConfig: {
      surfacesById: {
        home: { id: "home", routeBase: "/" },
        admin: { id: "admin", routeBase: "/", origin: "https://admin.example.com" }
      }
    }
  });
  const destinations = [];
  const signOuts = [];
  const app = renderer.createApp(
    defineComponent({
      setup() {
        for (const returnTo of ["https://admin.example.com/w/acme/settings", "https://evil.example.net/phish"]) {
          signOuts.push(useSignOut({
            goToEntry: async ({ resolvedRoute }) => destinations.push(resolvedRoute),
            authGuardRuntime: { async refresh() { return { authenticated: false }; } },
            returnTo
          }).signOut);
        }
        return () => null;
      }
    })
  );
  app.provide(SHELL_WEB_PLACEMENT_RUNTIME_KEY, {
    getContext: () => placementContext,
    setContext: () => placementContext,
    getPlacements: () => [],
    getRevision: () => 0,
    subscribe: () => () => {}
  });
  app.mount(node("root"));
  t.after(() => app.unmount());

  for (const signOut of signOuts) await signOut();

  assert.deepEqual(destinations, [
    `/auth/login?${new URLSearchParams({ returnTo: "https://admin.example.com/w/acme/settings" })}`,
    "/auth/login?returnTo=%2F"
  ]);
});
