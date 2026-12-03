import assert from "node:assert/strict";
import test from "node:test";
import { registerServiceWorkerRoutes } from "../src/server/serviceWorkerRoutes.js";

test("JSKIT's service worker is served at the root for the whole site, never from a long cache", async () => {
  const routes = [];
  registerServiceWorkerRoutes({ register: (method, path, options, handler) => routes.push({ method, path, options, handler }) });
  const [route] = routes;
  assert.deepEqual([route.method, route.path, route.options.auth], ["GET", "/jskit-sw.js", "public"]);
  const headers = {};
  let body = "";
  const reply = {
    header(name, value) {
      headers[name] = value;
      return reply;
    },
    send(value) {
      body = value;
    }
  };
  await route.handler({}, reply);
  assert.equal(headers["service-worker-allowed"], "/");
  assert.equal(headers["cache-control"], "no-cache");
  assert.match(headers["content-type"], /^text\/javascript/u);
  assert.match(body, /addEventListener\("push", onPush\)/u);
});
