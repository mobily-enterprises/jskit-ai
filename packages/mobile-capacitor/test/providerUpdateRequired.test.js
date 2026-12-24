import assert from "node:assert/strict";
import test from "node:test";
import { createCapabilityRuntime, defineProvider } from "@jskit-ai/kernel/shared/capabilities";

// Its own file: Capacitor's runtime (which the provider's modules import) reads the page's global Capacitor bridge once
// per process, when it is first imported, so the test puts the Android shell's bridge there before importing them.

/** Lets the provider's background work (the live update check after a 426) run until `done()` holds. */
async function until(done) {
  for (let turn = 0; turn < 50 && !done(); turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(done(), "the provider never got there");
}

test("inside a native app a bundle 426 updates the screens behind \"Updating…\" and a native 426 asks for a store update", async () => {
  const saved = {
    Capacitor: globalThis.Capacitor,
    CapacitorCustomPlatform: globalThis.CapacitorCustomPlatform,
    config: globalThis.__JSKIT_CLIENT_APP_CONFIG__,
    fetch: globalThis.fetch
  };
  globalThis.__JSKIT_CLIENT_APP_CONFIG__ = {
    mobile: {
      enabled: true,
      apiBaseUrl: "http://127.0.0.1:3000",
      auth: { customScheme: "exampleapp" },
      android: { versionName: "3.0" },
      liveUpdate: { publicKey: "test-bundle-key" }
    }
  };
  // The Android shell's bridge, as Capacitor's runtime reads it: the App plugin and the live update plugin installed.
  globalThis.CapacitorCustomPlatform = { name: "android" };
  globalThis.Capacitor = {
    isNativePlatform: () => true,
    Plugins: {
      App: {
        async getLaunchUrl() {
          return { url: "" };
        },
        async addListener() {
          return { remove() {} };
        }
      }
    },
    PluginHeaders: [{ name: "LiveUpdate", methods: [] }]
  };
  const { MobileCapacitorClientProvider } = await import("../src/client/providers/MobileCapacitorClientProvider.js");
  const requested = [];
  globalThis.fetch = async (url) => {
    const path = new URL(String(url)).pathname;
    requested.push(path);
    if (path === "/api/mobile/bundles/current") {
      return new Response(null, { status: 503 });
    }
    const update = path === "/api/bundle-floor" ? "bundle" : "native";
    return new Response(null, { status: 426, headers: { "x-jskit-update-required": update } });
  };

  let mobile = null;
  const runtime = createCapabilityRuntime({
    inputs: { "client.components": { register() {} } },
    providers: [
      MobileCapacitorClientProvider,
      defineProvider({
        id: "test.mobile.capacitor.update-probe",
        requires: { mobile: "client.mobile" },
        setup(capabilities) {
          mobile = capabilities.mobile;
          return {};
        }
      })
    ]
  });

  try {
    await runtime.start();
    assert.equal(mobile.appShell.platform, "android");

    await globalThis.fetch("/api/bundle-floor");
    // The bundle floor: the app asks for the current bundle at once, behind "Updating…" (here the server is down, so
    // it stays there offering Try again), and never sends the person to the store.
    await until(() => mobile.liveUpdates.updateFailed.value);
    assert.deepEqual(requested, ["/api/bundle-floor", "/api/mobile/bundles/current"]);
    assert.equal(mobile.liveUpdates.updating.value, true);
    assert.equal(mobile.updateRequired.value, false);

    await globalThis.fetch("/api/native-floor");
    assert.equal(mobile.updateRequired.value, true);
    assert.deepEqual(requested, ["/api/bundle-floor", "/api/mobile/bundles/current", "/api/native-floor"]);

    await runtime.shutdown();
  } finally {
    globalThis.Capacitor = saved.Capacitor;
    globalThis.CapacitorCustomPlatform = saved.CapacitorCustomPlatform;
    globalThis.__JSKIT_CLIENT_APP_CONFIG__ = saved.config;
    globalThis.fetch = saved.fetch;
  }
});
