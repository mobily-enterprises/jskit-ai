import assert from "node:assert/strict";
import test from "node:test";
import { createPinia } from "pinia";

import {
  createAuthClient,
  createMobileCallbackCompleter,
  NO_AUTH_REALTIME
} from "../src/client/runtime/authClient.js";
import { AUTH_GUARD_RUNTIME_INJECTION_KEY, AUTH_OAUTH_LAUNCH_CLIENT_INJECTION_KEY } from "../src/client/runtime/inject.js";

function createShell() {
  return {
    bootstrap: {
      async refresh() {}
    },
    placement: {
      getContext() {
        return {
          surfaceConfig: {
            defaultSurfaceId: "app",
            enabledSurfaceIds: ["app", "auth"]
          }
        };
      },
      setContext() {
        return this.getContext();
      }
    }
  };
}

test("auth client groups guard, OAuth launch and mobile callback behavior, and provides them once initialized", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (path, init = {}) => {
    requests.push([String(init.method || "GET").toUpperCase(), String(path), init.body ? JSON.parse(init.body) : null]);
    const payload = String(path) === "/api/session"
      ? { authenticated: true, username: "Ada", csrfToken: "csrf-1" }
      : { ok: true, provider: "google" };
    return { ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }), async json() { return payload; } };
  });
  const provided = new Map();
  const launched = [];
  // An app's launch client, which holds the key of the sign-in it started.
  const mobile = { oauthLaunch: { async open({ url }) { launched.push(url); return true; }, takeAttempt: () => "attempt-1" } };
  const auth = createAuthClient({
    mobile,
    pinia: createPinia(),
    realtime: NO_AUTH_REALTIME,
    shell: createShell(),
    vueApp: {
      provide(key, value) {
        provided.set(key, value);
      }
    }
  });
  assert.equal(provided.size, 0, "nothing is provided before initialize");

  assert.equal((await auth.guard.initialize()).username, "Ada");
  assert.equal(await auth.oauthLaunch.open({ url: "/api/oauth/google/start" }), true);
  assert.deepEqual(launched, ["/api/oauth/google/start"]);
  // On the web there is no phone sheet: the sign-in goes through the browser launch.
  assert.equal(await auth.oauthLaunch.signInNatively("apple"), false);
  assert.equal(await auth.oauthLaunch.reauthorizeNatively("apple"), "");

  const completed = await auth.mobileCallback.completeFromUrl({
    url: "https://app.example.test/auth/login?code=code-1&state=state-1&oauthProvider=google",
    refreshSession: async () => ({ authenticated: true })
  });
  assert.deepEqual([completed.handled, completed.completed, completed.returnTo], [true, true, "/"]);
  assert.equal(requests.find(([, path]) => path === "/api/oauth/complete")[2].attempt, "attempt-1", "the held attempt is sent");
  const unheld = await createMobileCallbackCompleter().completeFromUrl({ url: "https://app.example.test/home" });
  assert.deepEqual([unheld.handled, unheld.completed], [false, false]);

  await auth.initialize();
  assert.deepEqual([...provided.keys()], [AUTH_GUARD_RUNTIME_INJECTION_KEY, AUTH_OAUTH_LAUNCH_CLIENT_INJECTION_KEY]);
  assert.equal(provided.get(AUTH_GUARD_RUNTIME_INJECTION_KEY), auth.guard);
  assert.equal(provided.get(AUTH_OAUTH_LAUNCH_CLIENT_INJECTION_KEY), auth.oauthLaunch);
  auth.dispose();
});

test("auth client refreshes the session over HTTP before realtime reconnects", async (t) => {
  const sessionReads = [];
  t.mock.method(globalThis, "fetch", async (path) => {
    sessionReads.push(path);
    return { ok: true, status: 200, async json() { return { authenticated: false }; } };
  });
  let beforeReconnect = null;
  let released = false;
  const realtime = {
    socket: { on() {}, off() {} },
    setBeforeReconnect(prepare) {
      beforeReconnect = prepare;
      return () => { released = true; };
    }
  };
  const auth = createAuthClient({ pinia: createPinia(), realtime, shell: createShell(), vueApp: { provide() {} } });
  await auth.initialize();
  const readsAtStartup = sessionReads.length;

  await beforeReconnect();
  assert.equal(sessionReads.length, readsAtStartup + 1);
  assert.equal(sessionReads.at(-1), "/api/session");
  auth.dispose();
  assert.equal(released, true);
});

test("inside an app each realtime handshake signs in with a fresh socket ticket; on the web it sets none", async (t) => {
  const asked = [];
  t.mock.method(globalThis, "fetch", async (path, init = {}) => {
    asked.push([String(path), init.body ? JSON.parse(init.body).purpose : ""]);
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      async json() {
        return { csrfToken: "c1", ticket: `t${asked.length}` };
      }
    };
  });
  let handshakeAuth = null;
  let released = false;
  const realtime = {
    socket: { on() {}, off() {} },
    setBeforeReconnect: () => () => {},
    setHandshakeAuth(provide) {
      handshakeAuth = provide;
      return () => { released = true; };
    }
  };
  const mobile = { appShell: { native: true }, nativePlugin: () => null };
  const auth = createAuthClient({ mobile, pinia: createPinia(), realtime, shell: createShell(), vueApp: { provide() {} } });
  assert.equal(typeof handshakeAuth, "function", "set before the socket's first handshake");
  const first = await handshakeAuth();
  const second = await handshakeAuth();
  assert.ok(first.ticket && second.ticket && first.ticket !== second.ticket, "a fresh ticket each time");
  assert.deepEqual(asked.filter(([path]) => path === "/api/session/ticket").map(([, purpose]) => purpose), ["socket", "socket"]);
  auth.dispose();
  assert.equal(released, true);

  handshakeAuth = null;
  createAuthClient({ pinia: createPinia(), realtime, shell: createShell(), vueApp: { provide() {} } }).dispose();
  assert.equal(handshakeAuth, null, "on the web the socket sends the page's cookies");
});
