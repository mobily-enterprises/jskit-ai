import assert from "node:assert/strict";
import test from "node:test";
import { createPinia } from "pinia";

import {
  createAuthClient,
  createMobileCallbackCompleter,
  NO_AUTH_REALTIME
} from "../src/client/runtime/authClient.js";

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

test("auth client groups guard, OAuth, and mobile callback behavior without a container", () => {
  const provided = new Map();
  const auth = createAuthClient({
    pinia: createPinia(),
    realtime: NO_AUTH_REALTIME,
    shell: createShell(),
    vueApp: {
      provide(key, value) {
        provided.set(key, value);
      }
    }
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

  assert.equal(typeof auth.guard.initialize, "function");
  assert.equal(typeof auth.oauthLaunch.open, "function");
  assert.equal(typeof auth.mobileCallback.completeFromUrl, "function");
  assert.equal(typeof auth.initialize, "function");
  assert.equal(typeof auth.dispose, "function");
  assert.equal(typeof createMobileCallbackCompleter().completeFromUrl, "function");
  assert.equal(provided.size, 0);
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
