import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { createRequire } from "node:module";
import { createPackageTestKnex, startTestFeatures } from "@jskit-ai/resource-runtime/test";
import { canonicalManifest } from "@jskit-ai/mobile-capacitor/shared/bundleManifest";
import { LiveUpdatesFeature } from "../../src/server/LiveUpdatesFeature.js";

const require = createRequire(import.meta.url);
const MIGRATION = require("../../migrations/mobile_bundles_initial.cjs");

/** The bundle key: its public half as MOBILE_BUNDLE_PUBLIC_KEY takes it, and a signer of manifests. */
function bundleKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    sign: (manifest) => sign("sha256", canonicalManifest(manifest), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64")
  };
}

/** runtime.storage in memory. */
function memoryStorage() {
  const items = new Map();
  return {
    items,
    async setItemRaw(key, value) { items.set(key, Buffer.from(value)); },
    async getItemRaw(key) { return items.get(key) ?? null; },
    async removeItem(key) { items.delete(key); }
  };
}

/**
 * A bundle ready to publish: its zip (as base64), its manifest and the key's signature.
 * @param {ReturnType<typeof bundleKey>} key
 * @param {{ version: string, minNativeVersion?: string, maxNativeVersion?: string, channel?: string, content?: string }} bundle
 */
function signedBundle(key, { version, minNativeVersion = "1.0", maxNativeVersion = "", channel = "production", content = `zip of ${version}` }) {
  const zip = Buffer.from(content);
  const manifest = {
    version,
    sha256: createHash("sha256").update(zip).digest("hex"),
    size: zip.length,
    minNativeVersion,
    maxNativeVersion,
    nativeFingerprint: "@capacitor/app@9.0.2",
    builtAt: "2026-12-03T10:00:00.000Z"
  };
  return { channel, manifest, signature: key.sign(manifest), zip: zip.toString("base64") };
}

/**
 * LiveUpdatesFeature over its migration, on SQLite in memory or the run's database, with storage in memory, a bundle
 * key, and an authorize that lets user "ops" manage bundles (none with `authorize: null`). `env` adds to or replaces
 * the runtime environment, MOBILE_BUNDLE_PUBLIC_KEY included.
 * @param {import("node:test").TestContext} t
 * @param {{ authorize?: Function | null, env?: Record<string, string> }} [options]
 */
async function startLiveUpdates(t, { authorize = (actor) => actor?.id === "ops", env = {} } = {}) {
  const knex = await createPackageTestKnex(t, { environment: process.env });
  await MIGRATION.up(knex);
  const key = bundleKey();
  const storage = memoryStorage();
  const routes = [];
  const started = await startTestFeatures({
    knex,
    features: [LiveUpdatesFeature],
    requires: { liveUpdates: "mobile-live-updates.core" },
    inputs: {
      "runtime.env": { MOBILE_BUNDLE_PUBLIC_KEY: key.publicKey, ...env },
      "runtime.http": { router: { register: (method, path, options, handler) => routes.push({ method, path, options, handler }) } },
      "runtime.storage": storage,
      ...(authorize ? { "mobile-live-updates.authorize": authorize } : {})
    }
  });
  t.after(() => started.stop());
  return { knex, key, storage, routes, liveUpdates: started.capabilities.liveUpdates };
}

const OPS = Object.freeze({ context: { actor: { id: "ops" } } });

export { OPS, bundleKey, signedBundle, startLiveUpdates };
