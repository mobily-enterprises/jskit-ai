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
