import assert from "node:assert/strict";
import test from "node:test";
import { createHttpWebClient } from "../src/client/lib/httpClient.js";
import { serverUrl } from "../src/client/lib/serverUrl.js";

const APP_SERVER = "https://api.example.com";

test("serverUrl leaves a server path as it is on the web, and points it at the server inside the app", () => {
  assert.equal(serverUrl("/api/things?page=2", { address: "" }), "/api/things?page=2");
  assert.equal(serverUrl("/api/things?page=2", { address: APP_SERVER }), "https://api.example.com/api/things?page=2");
  assert.equal(serverUrl("https://api.example.com/api/x", { address: APP_SERVER }), "https://api.example.com/api/x");
});

test("serverUrl refuses a path that is not the server's, naming it", () => {
  for (const value of ["api/things", "//evil.example/api", "https://evil.example/api", ""]) {
    assert.throws(() => serverUrl(value, { address: APP_SERVER }), /serverUrl\(\) takes a server path/u, value);
  }
  assert.throws(() => serverUrl("https://evil.example/api", { address: "" }), /serverUrl\(\) takes a server path/u);
});

test("the HTTP client sends every server path, the CSRF session read included, through serverUrl", async () => {
  const sent = [];
  const client = createHttpWebClient({
    serverAddress: APP_SERVER,
    fetchImpl: async (url) => {
      sent.push(String(url));
      return new Response(JSON.stringify({ csrfToken: "t", ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    }
  });
  await client.request("/api/things", { method: "POST", body: {} });
  assert.deepEqual(sent, ["https://api.example.com/api/session", "https://api.example.com/api/things"]);
});
