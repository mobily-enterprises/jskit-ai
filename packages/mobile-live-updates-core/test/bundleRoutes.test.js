import assert from "node:assert/strict";
import test from "node:test";
import { versionKey } from "@jskit-ai/mobile-capacitor/shared/bundleManifest";
import { expectFlatQueries } from "@jskit-ai/resource-runtime/test";
import { OPS, bundleKey, signedBundle, startLiveUpdates } from "./support/liveUpdatesHarness.js";

const device = (nativeVersion, bundleVersion, channel = "production") => ({ platform: "ios", nativeVersion, bundleVersion, channel });

test("a device gets the newest bundle its native version runs, and an app too old for the newest is told to update", async (t) => {
  const { liveUpdates, key } = await startLiveUpdates(t);
  await liveUpdates.publish(signedBundle(key, { version: "2.0.0.1", minNativeVersion: "2.0" }), OPS);
  await liveUpdates.publish(signedBundle(key, { version: "2.0.0.2", minNativeVersion: "2.0", maxNativeVersion: "2.9" }), OPS);
  await liveUpdates.publish(signedBundle(key, { version: "3.0.0.1", minNativeVersion: "3.0" }), OPS);

  const onTwo = await liveUpdates.current(device("2.5", "2.0.0.1"));
  assert.equal(onTwo.status, "update");
  assert.equal(onTwo.bundle.version, "2.0.0.2");
  assert.match(onTwo.bundle.url, /^\/api\/mobile\/bundles\/\d+\/download$/u);
  assert.equal(onTwo.bundle.manifest.version, "2.0.0.2");
  assert.deepEqual(await liveUpdates.current(device("2.5", "2.0.0.2")), { status: "updateRequired", minNativeVersion: "3.0" });
  assert.equal((await liveUpdates.current(device("3.1", "2.0.0.2"))).bundle.version, "3.0.0.1", "2.0.0.2 stops at native 2.9");
  assert.deepEqual(await liveUpdates.current(device("3.1", "3.0.0.1")), { status: "upToDate" });
  // A channel's bundles are its own.
  assert.deepEqual(await liveUpdates.current(device("3.1", "1.0", "beta")), { status: "upToDate" });
  await liveUpdates.publish(signedBundle(key, { version: "3.0.0.2", minNativeVersion: "3.0", channel: "beta" }), OPS);
  assert.equal((await liveUpdates.current(device("3.1", "3.0.0.1", "beta"))).bundle.version, "3.0.0.2");
  assert.deepEqual(await liveUpdates.current(device("3.1", "3.0.0.1")), { status: "upToDate" });
});

test("pin offers one version, older or newer; withdraw moves its devices back; pause offers nothing new", async (t) => {
  const { liveUpdates, key } = await startLiveUpdates(t);
  for (const version of ["1.0.0.1", "1.0.0.2", "1.0.0.3"]) await liveUpdates.publish(signedBundle(key, { version }), OPS);

  await liveUpdates.pin({ channel: "production", version: "1.0.0.2" }, OPS);
  const pinned = await liveUpdates.current(device("1.0", "1.0.0.3"));
  assert.deepEqual([pinned.status, pinned.bundle.version], ["revert", "1.0.0.2"]);
  assert.equal((await liveUpdates.current(device("1.0", "1.0.0.1"))).status, "update");
  assert.deepEqual(await liveUpdates.current(device("1.0", "1.0.0.2")), { status: "upToDate" });
  // Pinned to a bundle this app is too old for: the app is told to update from the store.
  await liveUpdates.publish(signedBundle(key, { version: "1.0.0.9", minNativeVersion: "3.0" }), OPS);
  await liveUpdates.pin({ channel: "production", version: "1.0.0.9" }, OPS);
  assert.deepEqual(await liveUpdates.current(device("1.0", "1.0.0.2")), { status: "updateRequired", minNativeVersion: "3.0" });
  await liveUpdates.withdraw({ channel: "production", version: "1.0.0.9" }, OPS);
  await liveUpdates.unpin({ channel: "production" }, OPS);
  assert.equal((await liveUpdates.current(device("1.0", "1.0.0.2"))).bundle.version, "1.0.0.3");

  await liveUpdates.withdraw({ channel: "production", version: "1.0.0.3" }, OPS);
  const withdrawn = await liveUpdates.current(device("1.0", "1.0.0.3"));
  assert.deepEqual([withdrawn.status, withdrawn.bundle.version], ["revert", "1.0.0.2"]);
  assert.deepEqual(await liveUpdates.current(device("1.0", "1.0.0.2")), { status: "upToDate" }, "a withdrawn bundle is never offered");
  await assert.rejects(liveUpdates.pin({ channel: "production", version: "1.0.0.3" }, OPS), { code: "mobileLiveUpdates.versionWithdrawn" });
  for (const version of ["1.0.0.1", "1.0.0.2"]) await liveUpdates.withdraw({ channel: "production", version }, OPS);
  assert.deepEqual(await liveUpdates.current(device("1.0", "1.0.0.2")), { status: "revert", bundle: null }, "none left: the built-in one");

  await liveUpdates.publish(signedBundle(key, { version: "1.0.0.4" }), OPS);
  await liveUpdates.pause({ channel: "production", paused: true }, OPS);
  assert.deepEqual(await liveUpdates.current(device("1.0", "1.0.0.1")), { status: "revert", bundle: null }, "paused, a withdrawn one still moves back");
  assert.deepEqual(await liveUpdates.current(device("1.0", "0.9")), { status: "upToDate" });
  await liveUpdates.pause({ channel: "production", paused: false }, OPS);
  assert.equal((await liveUpdates.current(device("1.0", "0.9"))).bundle.version, "1.0.0.4");
  const status = await liveUpdates.status({ channel: "production" }, OPS);
  assert.deepEqual(status.bundles.map(({ version, status: state }) => `${version} ${state}`), ["1.0.0.9 withdrawn", "1.0.0.4 active", "1.0.0.3 withdrawn", "1.0.0.2 withdrawn", "1.0.0.1 withdrawn"]);
});

test("publish refuses a bad signature, a swapped zip, a malformed manifest and a version already published", async (t) => {
  const { liveUpdates, key, storage } = await startLiveUpdates(t);
  const bundle = signedBundle(key, { version: "1.0.0.1" });
  await assert.rejects(liveUpdates.publish({ ...bundle, signature: signedBundle(bundleKey(), { version: "1.0.0.1" }).signature }, OPS),
    { status: 400, code: "mobileLiveUpdates.signatureInvalid" });
  await assert.rejects(liveUpdates.publish({ ...bundle, zip: Buffer.from("another zip!").toString("base64") }, OPS), { code: "mobileLiveUpdates.zipMismatch" });
  await assert.rejects(liveUpdates.publish({ ...bundle, manifest: { ...bundle.manifest, version: "next" } }, OPS), { code: "mobileLiveUpdates.manifestInvalid" });
  assert.equal(storage.items.size, 0, "nothing refused is stored");
  await liveUpdates.publish(bundle, OPS);
  await assert.rejects(liveUpdates.publish(bundle, OPS), { status: 409, code: "mobileLiveUpdates.versionTaken" });
  const { bundle: offered } = await liveUpdates.current(device("1.0", "0.1"));
  const zip = await liveUpdates.download(offered.id);
  assert.equal(zip.bytes.toString(), "zip of 1.0.0.1");
  await liveUpdates.report({ id: offered.id, outcome: "failed" });
  await liveUpdates.report({ id: offered.id, outcome: "applied" });
  await liveUpdates.report({ id: offered.id, outcome: "applied" });
  const [row] = (await liveUpdates.status({ channel: "production" }, OPS)).bundles;
  assert.deepEqual([row.applied, row.failures], [2, 1]);
  await assert.rejects(liveUpdates.report({ id: "999999", outcome: "applied" }), { status: 404 });
});

test("only someone the app's authorize names manages bundles, through a service key; without authorize, no one", async (t) => {
  const { liveUpdates, key, routes } = await startLiveUpdates(t);
  const bundle = signedBundle(key, { version: "1.0.0.1" });
  const stranger = { context: { actor: { id: "someone" } } };
  for (const call of [
    () => liveUpdates.publish(bundle, stranger),
    () => liveUpdates.withdraw({ channel: "production", version: "1.0.0.1" }, stranger),
    () => liveUpdates.pin({ channel: "production", version: "1.0.0.1" }, stranger),
    () => liveUpdates.unpin({ channel: "production" }, stranger),
    () => liveUpdates.pause({ channel: "production", paused: true }, stranger),
    () => liveUpdates.status({ channel: "production" }, {})
  ]) await assert.rejects(call(), { status: 403, code: "mobileLiveUpdates.notAllowed" });
  const operatorRoutes = routes.filter(({ options }) => options.auth !== "public");
  assert.deepEqual(operatorRoutes.map(({ method, path }) => `${method} ${path}`).sort(), [
    "GET /api/mobile/bundles/status",
    "POST /api/mobile/bundles",
    "POST /api/mobile/bundles/pause",
    "POST /api/mobile/bundles/pin",
    "POST /api/mobile/bundles/unpin",
    "POST /api/mobile/bundles/withdraw"
  ]);
  for (const { options } of operatorRoutes) assert.deepEqual([options.auth, options.config], ["required", { credentials: "bearer" }]);

  const unauthorized = await startLiveUpdates(t, { authorize: null });
  await assert.rejects(unauthorized.liveUpdates.publish(signedBundle(unauthorized.key, { version: "1.0.0.1" }), OPS), { code: "mobileLiveUpdates.notAllowed" });
});

test("what is current takes the same statements with 10 bundles on a channel as with 10,000", async (t) => {
  const { liveUpdates, knex } = await startLiveUpdates(t);
  let channel = 0;
  await expectFlatQueries({
    sizes: [10, 10_000],
    environment: process.env,
    knex,
    async seed(size) {
      const name = `size-${channel++}`;
      const rows = Array.from({ length: size }, (_, index) => {
        const version = `1.0.${index}`;
        return {
          channel: name,
          version,
          version_key: versionKey(version),
          min_native_version: "1.0",
          min_native_key: versionKey(index % 2 ? "9.0" : "1.0"),
          max_native_key: versionKey("999999999.999999999.999999999.999999999"),
          sha256: "a".repeat(64),
          size: 1,
          native_fingerprint: "",
          manifest: "{}",
          signature: "x",
          storage_key: `k${index}`,
          status: index % 3 ? "active" : "withdrawn"
        };
      });
      await knex.batchInsert("mobile_bundles", rows, 500);
      await knex("mobile_bundle_channels").insert({ channel: name, pinned_version: "", paused: false });
      return name;
    },
    run: (name) => liveUpdates.current(device("2.0", "1.0.3", name))
  });
});
