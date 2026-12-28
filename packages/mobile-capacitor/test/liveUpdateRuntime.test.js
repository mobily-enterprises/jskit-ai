import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { canonicalManifest } from "../src/shared/bundleManifest.js";
import { createLiveUpdate, NO_LIVE_UPDATE } from "../src/client/native/liveUpdate.js";
import { createLiveUpdateRuntime } from "../src/client/runtime/liveUpdateRuntime.js";

const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const PUBLIC_KEY = publicKey.export({ type: "spki", format: "der" }).toString("base64");

function offered(version, { id = version, key = privateKey } = {}) {
  const manifest = {
    version,
    sha256: "c".repeat(64),
    size: 10,
    minNativeVersion: "1.0",
    maxNativeVersion: "",
    nativeFingerprint: "",
    builtAt: "2026-12-03T10:00:00.000Z"
  };
  const signature = sign("sha256", canonicalManifest(manifest), { key, dsaEncoding: "ieee-p1363" }).toString("base64");
  return { id, version, url: `/api/mobile/bundles/${id}/download`, sha256: manifest.sha256, size: 10, manifest, signature };
}

/** The phone and the server, faked: the plugin's calls, the server's answers in order, and the app's foreground. */
function phone({ answers, ready = { previousBundleId: null, currentBundleId: null, rollback: false }, downloaded = [], unsaved = false, key = PUBLIC_KEY, reload = async () => {} }) {
  const calls = [];
  const requests = [];
  const plugin = {
    async ready() { calls.push("ready"); return ready; },
    async getBundles() { return { bundleIds: downloaded }; },
    async downloadBundle(options) { calls.push(`download ${options.bundleId} ${options.url} ${options.checksum.slice(0, 4)}`); },
    async setNextBundle({ bundleId }) { calls.push(`next ${bundleId}`); },
    async reload() { calls.push("reload"); await reload(); }
  };
  let activeHandler = null;
  let clock = 0;
  let nativeUpdates = 0;
  const pending = [...answers];
  const runtime = createLiveUpdateRuntime({
    liveUpdate: createLiveUpdate({ plugin }),
    appShell: { onActiveChange(handler) { activeHandler = handler; return () => { activeHandler = null; }; } },
    settings: { channel: "production", publicKey: key, resumeAfterMinutes: 15 },
    platform: "ios",
    nativeVersion: "2.0",
    readRunningVersion: async () => "2.0.0.1",
    async fetchServer(path, init = {}) {
      requests.push(`${init.method || "GET"} ${path}${init.body ? ` ${init.body}` : ""}`);
      const answer = path.startsWith("/api/mobile/bundles/current") ? pending.shift() : { ok: true };
      // An Error stands for a phone that can't reach the server.
      if (answer instanceof Error) throw answer;
      return { ok: true, status: 200, json: async () => answer };
    },
    serverAddress: (path) => `https://api.example.com${path}`,
    hasUnsavedEdits: () => unsaved,
    onNativeUpdateRequired: () => { nativeUpdates += 1; },
    now: () => clock,
    logger: { warn() {} }
  });
  return {
    runtime,
    calls,
    requests,
    nativeUpdates: () => nativeUpdates,
    async away(minutes) {
      activeHandler(false);
      clock += minutes * 60_000;
      activeHandler(true);
      await new Promise((resolve) => setImmediate(resolve));
      await runtime.check();
    },
    setUnsaved(value) { unsaved = value; }
  };
}

test("a newer bundle downloads in the background and waits for the next launch, or a resume after the wait without unsaved edits", async () => {
  const app = phone({ answers: [{ status: "update", bundle: offered("2.0.0.2", { id: "7" }) }, { status: "upToDate" }, { status: "upToDate" }] });
  await app.runtime.start();
  assert.deepEqual(app.requests, ["GET /api/mobile/bundles/current?platform=ios&nativeVersion=2.0&bundleVersion=2.0.0.1&channel=production"]);
  assert.deepEqual(app.calls, ["download 7 https://api.example.com/api/mobile/bundles/7/download cccc", "next 7"], "never applied mid-session");

  await app.away(5);
  assert.equal(app.calls.includes("reload"), false, "back after 5 minutes: not yet");
  app.setUnsaved(true);
  await app.away(20);
  assert.equal(app.calls.includes("reload"), false, "a form holds unsaved edits");
  app.setUnsaved(false);
  await app.away(20);
  assert.equal(app.calls.at(-1), "reload");
});

test("a bundle not signed with the app's key, or whose manifest differs from the offer, is never downloaded", async () => {
  const stranger = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
  const swapped = { ...offered("2.0.0.3"), sha256: "d".repeat(64) };
  const app = phone({ answers: [{ status: "update", bundle: offered("2.0.0.2", { key: stranger }) }, { status: "update", bundle: swapped }] });
  await app.runtime.start();
  await app.runtime.check();
  assert.deepEqual(app.calls, []);
});

test("a revert sets the older bundle, or the built-in one, and a bundle already downloaded is not downloaded again", async () => {
  const app = phone({ answers: [{ status: "revert", bundle: offered("2.0.0.0", { id: "3" }) }, { status: "revert", bundle: null }], downloaded: ["3"] });
  await app.runtime.start();
  await app.runtime.check();
  assert.deepEqual(app.calls, ["next 3", "next null"]);
});

test("ready() is called once the first screen is up, and the outcome is reported: applied, or rolled back", async () => {
  const applied = phone({ answers: [], ready: { previousBundleId: null, currentBundleId: "7", rollback: false } });
  await applied.runtime.markReady();
  const rolledBack = phone({ answers: [], ready: { previousBundleId: "8", currentBundleId: null, rollback: true } });
  await rolledBack.runtime.markReady();
  const same = phone({ answers: [], ready: { previousBundleId: "7", currentBundleId: "7", rollback: false } });
  await same.runtime.markReady();
  assert.deepEqual([applied.calls, rolledBack.calls, same.calls], [["ready"], ["ready"], ["ready"]]);
  assert.deepEqual(applied.requests, ["POST /api/mobile/bundles/report {\"id\":\"7\",\"outcome\":\"applied\"}"]);
  assert.deepEqual(rolledBack.requests, ["POST /api/mobile/bundles/report {\"id\":\"8\",\"outcome\":\"failed\"}"]);
  assert.deepEqual(same.requests, []);
});

test("below the bundle floor it applies the current bundle at once, or asks for a store update when none runs here", async () => {
  const app = phone({ answers: [{ status: "update", bundle: offered("2.0.0.5", { id: "9" }) }] });
  const updating = app.runtime.forceUpdate();
  assert.equal(app.runtime.updating.value, true);
  await updating;
  assert.deepEqual(app.calls.slice(-2), ["next 9", "reload"]);

  const tooOld = phone({ answers: [{ status: "updateRequired", minNativeVersion: "3.0" }] });
  await tooOld.runtime.forceUpdate();
  assert.equal(tooOld.runtime.updating.value, false);
  assert.equal(tooOld.nativeUpdates(), 1, "\"please update\" is asked for once");
});

test("without the bundle key built into the app live updates are off: nothing is asked, and below the floor it asks for a store update", async () => {
  const app = phone({ answers: [{ status: "update", bundle: offered("2.0.0.5", { id: "9" }) }], key: "" });
  await app.runtime.start();
  assert.equal(await app.runtime.check(), "disabled");
  assert.deepEqual([app.requests, app.calls], [[], []]);
  await app.runtime.forceUpdate();
  assert.deepEqual([app.runtime.updating.value, app.runtime.updateFailed.value, app.nativeUpdates(), app.requests], [false, false, 1, []]);
});

test("below the bundle floor a bundle that fetched but would not start stays on Updating, says so, and Try again starts it", async () => {
  let refuse = true;
  const app = phone({
    answers: [{ status: "update", bundle: offered("2.0.0.5", { id: "9" }) }, { status: "update", bundle: offered("2.0.0.5", { id: "9" }) }],
    downloaded: ["9"],
    reload: async () => { if (refuse) throw new Error("The bundle could not be loaded."); }
  });
  await app.runtime.forceUpdate();
  assert.deepEqual([app.runtime.updating.value, app.runtime.updateFailed.value, app.nativeUpdates()], [true, true, 0]);
  refuse = false;
  await app.runtime.forceUpdate();
  assert.equal(app.runtime.updateFailed.value, false);
  assert.deepEqual(app.calls, ["next 9", "reload", "next 9", "reload"]);
});

test("below the bundle floor without a connection it stays on Updating, says so, and Try again finishes the update", async () => {
  const app = phone({ answers: [new TypeError("Failed to fetch"), { status: "update", bundle: offered("2.0.0.5", { id: "9" }) }] });
  await app.runtime.forceUpdate();
  assert.deepEqual([app.runtime.updating.value, app.runtime.updateFailed.value, app.nativeUpdates()], [true, true, 0],
    "no store update is asked for: the store has nothing newer for a phone that is only offline");
  await app.runtime.forceUpdate();
  assert.equal(app.runtime.updateFailed.value, false);
  assert.deepEqual(app.calls.slice(-2), ["next 9", "reload"]);
});

test("on the web, without the plugin, it asks nothing and does nothing", async () => {
  const requests = [];
  const runtime = createLiveUpdateRuntime({
    liveUpdate: NO_LIVE_UPDATE,
    appShell: { onActiveChange: () => () => {} },
    settings: { channel: "production", publicKey: PUBLIC_KEY, resumeAfterMinutes: 15 },
    platform: "web",
    nativeVersion: "",
    readRunningVersion: async () => "",
    fetchServer: async (path) => { requests.push(path); return { ok: true, json: async () => ({}) }; },
    serverAddress: (path) => path,
    hasUnsavedEdits: () => false,
    onNativeUpdateRequired: () => {},
    now: () => 0,
    logger: { warn() {} }
  });
  await runtime.start();
  await runtime.markReady();
  assert.deepEqual(requests, []);
});
