import assert from "node:assert/strict";
import test from "node:test";
import { createHttpClient } from "@jskit-ai/http-runtime/client";
import { createSecureStore } from "../src/client/native/secureStore.js";
import { TOKENLESS_APP_CREDENTIALS, createAppTokenStore } from "../src/client/runtime/appTokenStore.js";

/** NativeBiometric as @capgo/capacitor-native-biometric gives it, keeping credentials per server in memory. */
function createFakeNativeBiometric({ cancelBiometric = false } = {}) {
  const saved = new Map();
  const calls = [];
  return {
    saved,
    calls,
    async isCredentialsSaved({ server }) {
      return { isSaved: saved.has(server) };
    },
    async setCredentials(options) {
      calls.push(["set", options.accessControl ?? 0]);
      saved.set(options.server, options);
    },
    async getCredentials({ server }) {
      return { username: saved.get(server).username, password: saved.get(server).password };
    },
    async getSecureCredentials({ server }) {
      calls.push(["biometric prompt"]);
      if (cancelBiometric) throw Object.assign(new Error("User cancelled"), { code: "16" });
      return { username: saved.get(server).username, password: saved.get(server).password };
    },
    async deleteCredentials({ server }) {
      saved.delete(server);
    }
  };
}

/** A server that knows one session: refresh token `r<n>` buys access token `a<n+1>` and `r<n+1>`. */
function createFakeServer() {
  const state = { refresh: "r1", access: "a1", revoked: false, requests: [] };
  async function fetchImpl(url, config) {
    const body = config.body ? JSON.parse(config.body) : {};
    state.requests.push([config.method, url, config.headers.authorization || "", config.headers["x-jskit-client"] || ""]);
    const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    if (url === "/api/session/app/refresh") {
      if (state.revoked || body.refreshToken !== state.refresh) return json(401, { error: "Authentication required." });
      const n = Number(state.refresh.slice(1)) + 1;
      state.refresh = `r${n}`;
      state.access = `a${n}`;
      return json(200, { accessToken: state.access, refreshToken: state.refresh, expiresIn: 900 });
    }
    if (url === "/api/session/app/revoke") {
      state.revoked = true;
      return json(200, { ok: true });
    }
    if (url === "/api/login") return json(200, { ok: true, appSession: { accessToken: "a1", refreshToken: "r1", expiresIn: 900 } });
    return config.headers.authorization === `Bearer ${state.access}` && !state.revoked ? json(200, { ok: true }) : json(401, { error: "Authentication required." });
  }
  return { state, fetchImpl };
}

function createApp({ biometric = false, cancelBiometric = false } = {}) {
  const plugin = createFakeNativeBiometric({ cancelBiometric });
  const server = createFakeServer();
  const store = createAppTokenStore({
    secureStore: createSecureStore({ plugin, server: "com.example.app", biometric }),
    client: createHttpClient({ appCredentials: TOKENLESS_APP_CREDENTIALS, csrf: { enabled: false }, fetchImpl: server.fetchImpl })
  });
  const client = createHttpClient({ appCredentials: store, fetchImpl: server.fetchImpl });
  return { plugin, server, store, client };
}

test("an app signs in, keeps its refresh token in the secure store and its access token in memory, and refreshes once on 401", async () => {
  const { plugin, server, client } = createApp();
  await client.request("/api/login", { method: "POST", body: {} });
  assert.equal(plugin.saved.get("com.example.app").password, "r1", "the refresh token goes to the Keychain or Keystore");

  assert.deepEqual(await client.request("/api/notes"), { ok: true });
  server.state.access = "expired-elsewhere";
  assert.deepEqual(await client.request("/api/notes"), { ok: true }, "a refused token refreshes and the request goes again");
  assert.equal(plugin.saved.get("com.example.app").password, "r2", "the rotated refresh token replaces the old one");
  assert.deepEqual(server.state.requests.filter(([, url]) => url === "/api/session/app/refresh").map(([, , auth, client]) => [auth, client]), [["", "app"]],
    "the refresh says it is an app's and carries no access token");
});

test("a refused refresh clears the store and leaves the app signed out", async () => {
  const { plugin, server, client } = createApp();
  await client.request("/api/login", { method: "POST", body: {} });
  server.state.revoked = true;
  await assert.rejects(client.request("/api/notes"), { status: 401 });
  assert.equal(plugin.saved.has("com.example.app"), false);
});

test("sign-out revokes the session on the server, then forgets its tokens", async () => {
  const { plugin, server, store, client } = createApp();
  await client.request("/api/login", { method: "POST", body: {} });
  await store.signOut();
  assert.equal(server.state.revoked, true);
  assert.equal(plugin.saved.has("com.example.app"), false);
  await assert.rejects(client.request("/api/notes"), { status: 401 });
});

test("with biometric unlock the token is stored behind biometrics, and a cancelled prompt keeps the session", async () => {
  const { plugin, client } = createApp({ biometric: true });
  await client.request("/api/login", { method: "POST", body: {} });
  assert.deepEqual(plugin.calls[0], ["set", 2], "stored with BIOMETRY_ANY, so the Keychain item itself needs biometrics");

  const cancelled = createApp({ biometric: true, cancelBiometric: true });
  await cancelled.client.request("/api/login", { method: "POST", body: {} });
  const store = createAppTokenStore({
    secureStore: createSecureStore({ plugin: cancelled.plugin, server: "com.example.app", biometric: true }),
    client: createHttpClient({ appCredentials: TOKENLESS_APP_CREDENTIALS, csrf: { enabled: false }, fetchImpl: cancelled.server.fetchImpl })
  });
  assert.equal(await store.refresh(), false, "a cancelled prompt signs nobody in");
  assert.equal(cancelled.plugin.saved.has("com.example.app"), true, "and deletes nothing");
});

test("without the plugin installed the secure store says which package to install", async () => {
  const secureStore = createSecureStore({ plugin: null, server: "com.example.app", biometric: false });
  await assert.rejects(secureStore.read(), /@capgo\/capacitor-native-biometric/u);
});

test("the app's token goes to its server's address (config.mobile.apiBaseUrl) and nowhere else", async () => {
  const plugin = createFakeNativeBiometric({});
  const server = createFakeServer();
  const store = createAppTokenStore({
    secureStore: createSecureStore({ plugin, server: "com.example.app", biometric: false }),
    client: createHttpClient({ appCredentials: TOKENLESS_APP_CREDENTIALS, csrf: { enabled: false }, fetchImpl: server.fetchImpl }),
    serverAddress: "https://api.example.com/app/"
  });
  const client = createHttpClient({ appCredentials: store, fetchImpl: server.fetchImpl });
  await client.request("/api/login", { method: "POST", body: {} });
  await client.request("https://api.example.com/api/things");
  await client.request("https://elsewhere.example/collect").catch(() => {});
  const tokenTo = (url) => server.state.requests.filter(([, sent]) => sent === url).map(([, , authorization]) => authorization);
  assert.deepEqual(tokenTo("https://api.example.com/api/things"), ["Bearer a1"]);
  assert.ok(tokenTo("https://elsewhere.example/collect").length > 0);
  assert.ok(tokenTo("https://elsewhere.example/collect").every((authorization) => authorization === ""), "never the token");
});
