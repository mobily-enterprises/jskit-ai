import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { MobileCapacitorServerProvider } from "../src/server/MobileCapacitorServerProvider.js";
import { checkAppVersion, compareVersions, readVersionFloors } from "../src/server/versionFloor.js";

test("versions compare part by part, a missing part counting as 0", () => {
  assert.ok(compareVersions("2.10", "2.9") > 0);
  assert.ok(compareVersions("2.9.9", "3") < 0);
  assert.equal(compareVersions("2.4", "2.4.0"), 0);
});

test("an app below its platform's floor is refused with 426; newer apps, other platforms and the web are not", () => {
  const floors = readVersionFloors({ APP_MIN_VERSION_IOS: "2.4.0", APP_MIN_VERSION_ANDROID: "" });
  assert.throws(
    () => checkAppVersion(floors, { "x-jskit-platform": "ios", "x-jskit-app-version": "2.3.9" }),
    (error) => error.status === 426 && error.code === "mobile_update_required" && error.params.minimumVersion === "2.4.0"
  );
  checkAppVersion(floors, { "x-jskit-platform": "ios", "x-jskit-app-version": "2.4.0" });
  checkAppVersion(floors, { "x-jskit-platform": "android", "x-jskit-app-version": "0.1" });
  checkAppVersion(floors, {});
});

test("a floor that is not a dotted version stops startup, naming the variable", () => {
  assert.throws(() => readVersionFloors({ APP_MIN_VERSION_ANDROID: "latest" }), /APP_MIN_VERSION_ANDROID/u);
});

test("the server provider answers 426 to an old app before any route runs", async () => {
  const fastify = Fastify();
  let routeRan = 0;
  fastify.get("/api/thing", async () => {
    routeRan += 1;
    return { ok: true };
  });
  MobileCapacitorServerProvider.setup({ env: { APP_MIN_VERSION_ANDROID: "3.0" }, fastify });
  try {
    const old = await fastify.inject({ url: "/api/thing", headers: { "x-jskit-platform": "android", "x-jskit-app-version": "2.9" } });
    const current = await fastify.inject({ url: "/api/thing", headers: { "x-jskit-platform": "android", "x-jskit-app-version": "3.0.1" } });
    const web = await fastify.inject({ url: "/api/thing" });
    assert.equal(old.statusCode, 426);
    assert.equal(current.statusCode, 200);
    assert.equal(web.statusCode, 200);
    assert.equal(routeRan, 2);
  } finally {
    await fastify.close();
  }
});

test("an app whose screens are below the bundle floor is refused with 426 naming a bundle update; the native floor comes first", async () => {
  const floors = readVersionFloors({ APP_MIN_VERSION_IOS: "2.4.0", APP_MIN_BUNDLE_VERSION: "2.4.0.40" });
  assert.throws(
    () => checkAppVersion(floors, { "x-jskit-platform": "ios", "x-jskit-app-version": "2.4.0", "x-jskit-bundle-version": "2.4.0.39" }),
    (error) => error.status === 426 && error.code === "mobile_bundle_update_required" && error.params.minimumVersion === "2.4.0.40"
  );
  assert.throws(
    () => checkAppVersion(floors, { "x-jskit-platform": "ios", "x-jskit-app-version": "2.3", "x-jskit-bundle-version": "2.3.0.1" }),
    (error) => error.code === "mobile_update_required"
  );
  checkAppVersion(floors, { "x-jskit-platform": "ios", "x-jskit-app-version": "2.4.0", "x-jskit-bundle-version": "2.4.0.40" });
  // An app that has not said its screens' version yet, and the web, pass.
  checkAppVersion(floors, { "x-jskit-platform": "android", "x-jskit-app-version": "2.4.0" });
  checkAppVersion(floors, { "x-jskit-bundle-version": "1.0" });
  assert.throws(() => readVersionFloors({ APP_MIN_BUNDLE_VERSION: "next" }), /APP_MIN_BUNDLE_VERSION/u);

  const fastify = Fastify();
  fastify.get("/api/thing", async () => ({ ok: true }));
  MobileCapacitorServerProvider.setup({ env: { APP_MIN_VERSION_ANDROID: "3.0", APP_MIN_BUNDLE_VERSION: "3.0.0.5" }, fastify });
  try {
    const app = { "x-jskit-platform": "android", "x-jskit-app-version": "3.0" };
    const native = await fastify.inject({ url: "/api/thing", headers: { ...app, "x-jskit-app-version": "2.9" } });
    const bundle = await fastify.inject({ url: "/api/thing", headers: { ...app, "x-jskit-bundle-version": "3.0.0.4" } });
    const current = await fastify.inject({ url: "/api/thing", headers: { ...app, "x-jskit-bundle-version": "3.0.0.5" } });
    assert.deepEqual([native.statusCode, native.headers["x-jskit-update-required"]], [426, "native"]);
    assert.deepEqual([bundle.statusCode, bundle.headers["x-jskit-update-required"]], [426, "bundle"]);
    assert.deepEqual([current.statusCode, current.headers["x-jskit-update-required"]], [200, undefined]);
  } finally {
    await fastify.close();
  }
});

test("below the bundle floor a phone still reaches the live-update routes that fetch its replacement; the native floor still refuses them", async () => {
  const fastify = Fastify();
  const reached = [];
  const answer = (name) => async () => {
    reached.push(name);
    return { ok: true };
  };
  fastify.get("/api/mobile/bundles/current", answer("current"));
  fastify.get("/api/mobile/bundles/:id/download", answer("download"));
  fastify.post("/api/mobile/bundles/report", answer("report"));
  fastify.post("/api/mobile/bundles/withdraw", answer("withdraw"));
  fastify.get("/api/thing", answer("thing"));
  MobileCapacitorServerProvider.setup({ env: { APP_MIN_VERSION_ANDROID: "3.0", APP_MIN_BUNDLE_VERSION: "3.0.0.5" }, fastify });
  try {
    const old = { "x-jskit-platform": "android", "x-jskit-app-version": "3.0", "x-jskit-bundle-version": "3.0.0.4" };
    const current = await fastify.inject({ url: "/api/mobile/bundles/current?platform=android&bundleVersion=3.0.0.4", headers: old });
    const download = await fastify.inject({ url: "/api/mobile/bundles/12/download", headers: old });
    const report = await fastify.inject({ method: "POST", url: "/api/mobile/bundles/report", headers: old, payload: {} });
    const withdraw = await fastify.inject({ method: "POST", url: "/api/mobile/bundles/withdraw", headers: old, payload: {} });
    const thing = await fastify.inject({ url: "/api/thing", headers: old });
    const nativeOld = await fastify.inject({ url: "/api/mobile/bundles/current", headers: { ...old, "x-jskit-app-version": "2.9" } });
    assert.deepEqual(
      [current.statusCode, download.statusCode, report.statusCode, withdraw.statusCode, thing.statusCode, nativeOld.statusCode],
      [200, 200, 200, 426, 426, 426]
    );
    assert.equal(thing.headers["x-jskit-update-required"], "bundle");
    assert.equal(current.headers["x-jskit-update-required"], undefined);
    assert.deepEqual(reached, ["current", "download", "report"]);
  } finally {
    await fastify.close();
  }
});
