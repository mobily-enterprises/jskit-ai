import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { readWellKnownFiles, registerWellKnownRoutes } from "../src/server/wellKnown.js";

const CONFIG = { mobile: { enabled: true, ios: { bundleId: "com.example.app" }, android: { packageName: "com.example.app" } } };
const ENV = { APP_IOS_TEAM_ID: "ABCDE12345", APP_ANDROID_CERT_SHA256: "aa:bb:cc, DD:EE:FF" };

async function serve(t, config, env) {
  const app = Fastify();
  t.after(() => app.close());
  registerWellKnownRoutes(app, readWellKnownFiles(config, env));
  return app;
}

test("the server answers apple-app-site-association and assetlinks.json as JSON, at their paths, without a redirect", async (t) => {
  const app = await serve(t, CONFIG, ENV);
  const apple = await app.inject({ method: "GET", url: "/.well-known/apple-app-site-association" });
  assert.equal(apple.statusCode, 200);
  assert.match(apple.headers["content-type"], /^application\/json/u);
  assert.equal(apple.headers.location, undefined);
  assert.deepEqual(apple.json().applinks.details, [{
    appIDs: ["ABCDE12345.com.example.app"],
    components: [{ "/": "/api/*", exclude: true }, { "/": "/.well-known/*", exclude: true }, { "/": "/*" }]
  }]);

  const android = await app.inject({ method: "GET", url: "/.well-known/assetlinks.json" });
  assert.equal(android.statusCode, 200);
  assert.match(android.headers["content-type"], /^application\/json/u);
  assert.deepEqual(android.json()[0].target, { namespace: "android_app", package_name: "com.example.app", sha256_cert_fingerprints: ["AA:BB:CC", "DD:EE:FF"] });
});

test("a file whose settings are missing answers 404, never an empty file", async (t) => {
  const app = await serve(t, { mobile: { enabled: true, ios: { bundleId: "com.example.app" } } }, {});
  assert.equal((await app.inject({ method: "GET", url: "/.well-known/apple-app-site-association" })).statusCode, 404);
  assert.equal((await app.inject({ method: "GET", url: "/.well-known/assetlinks.json" })).statusCode, 404);
});

// An async handler that sends its reply without returning it has Fastify report FST_ERR_REP_ALREADY_SENT ("did you
// forget to return reply?"), which the kernel's error handling logs as a warning with a stack on every request, at each
// of Apple's and Google's link checks. Each handler returns the reply it sent, both files and their 404s.
test("each file's handler returns the reply it sent, its 404 too", async () => {
  for (const env of [ENV, {}]) {
    const handlers = [];
    registerWellKnownRoutes({ get: (path, options, handler) => handlers.push(handler) }, readWellKnownFiles(CONFIG, env));
    assert.equal(handlers.length, 2);
    for (const handler of handlers) {
      const reply = { code: () => reply, header: () => reply, send: () => reply };
      assert.equal(await handler({}, reply), reply);
    }
  }
});
