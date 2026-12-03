import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { canonicalManifest, compareVersions, readBundleManifest, verifyBundleSignature, versionKey } from "../src/shared/bundleManifest.js";

const MANIFEST = Object.freeze({
  version: "2.4.0.37",
  sha256: "a".repeat(64),
  size: 52_000,
  minNativeVersion: "2.4.0",
  maxNativeVersion: "",
  nativeFingerprint: "@capacitor/app@9.0.2,@capacitor/browser@9.0.2",
  builtAt: "2026-12-03T10:00:00.000Z"
});

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return { publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"), privateKey };
}

const signed = (manifest, privateKey) => sign("sha256", canonicalManifest(manifest), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64");

test("a manifest signed with the bundle key is accepted; a wrong key, an edited manifest and a swapped zip hash are refused", async () => {
  const bundleKey = keyPair();
  const signature = signed(MANIFEST, bundleKey.privateKey);
  assert.equal(await verifyBundleSignature({ manifest: MANIFEST, signature, publicKey: bundleKey.publicKey }), true);
  assert.equal(await verifyBundleSignature({ manifest: MANIFEST, signature, publicKey: keyPair().publicKey }), false);
  assert.equal(await verifyBundleSignature({ manifest: { ...MANIFEST, minNativeVersion: "1.0" }, signature, publicKey: bundleKey.publicKey }), false);
  assert.equal(await verifyBundleSignature({ manifest: { ...MANIFEST, sha256: "b".repeat(64) }, signature, publicKey: bundleKey.publicKey }), false);
  assert.equal(await verifyBundleSignature({ manifest: MANIFEST, signature: "not-base64!", publicKey: bundleKey.publicKey }), false);
  assert.equal(await verifyBundleSignature({ manifest: { ...MANIFEST, size: -1 }, signature, publicKey: bundleKey.publicKey }), false);
});

test("a manifest field that is missing or malformed is refused by name", () => {
  assert.throws(() => readBundleManifest({ ...MANIFEST, version: "latest" }), /version/u);
  assert.throws(() => readBundleManifest({ ...MANIFEST, sha256: "A".repeat(64) }), /sha256/u);
  assert.throws(() => readBundleManifest({ ...MANIFEST, builtAt: undefined }), /builtAt/u);
  assert.deepEqual(readBundleManifest({ ...MANIFEST, extra: "ignored" }), MANIFEST);
});

test("version keys sort as text the way versions compare", () => {
  const versions = ["2.10", "2.9.9", "10.0", "2.10.0.1", "2.4"];
  const byKey = [...versions].sort((left, right) => versionKey(left).localeCompare(versionKey(right)));
  const byVersion = [...versions].sort(compareVersions);
  assert.deepEqual(byKey, byVersion);
  assert.deepEqual(byVersion, ["2.4", "2.9.9", "2.10", "2.10.0.1", "10.0"]);
});
