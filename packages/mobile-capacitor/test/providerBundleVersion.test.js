import assert from "node:assert/strict";
import test from "node:test";
import { createCapabilityRuntime, defineProvider } from "@jskit-ai/kernel/shared/capabilities";

// Its own file: Capacitor's runtime (which the provider's modules import) reads the page's global Capacitor bridge once
// per process, when it is first imported, so the test puts the Android shell's bridge there before importing them.

test("inside a native app the running bundle's version is read from its jskit-bundle.json and sent on every API request", async () => {
  const saved = {
    Capacitor: globalThis.Capacitor,
    CapacitorCustomPlatform: globalThis.CapacitorCustomPlatform,
    config: globalThis.__JSKIT_CLIENT_APP_CONFIG__,
    fetch: globalThis.fetch,
    document: Object.getOwnPropertyDescriptor(globalThis, "document")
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
  globalThis.CapacitorCustomPlatform = { name: "android" };
  globalThis.Capacitor = {
    isNativePlatform: () => true,
    Plugins: { App: { async getLaunchUrl() { return { url: "" }; }, async addListener() { return { remove() {} }; } } },
    PluginHeaders: [{ name: "LiveUpdate", methods: [] }]
  };
  const { MobileCapacitorClientProvider } = await import("../src/client/providers/MobileCapacitorClientProvider.js");
  const requested = [];
  globalThis.fetch = async (url, init = {}) => {
    const address = new URL(String(url));
    requested.push({ url: address.href, headers: Object.fromEntries(new Headers(init.headers)) });
    if (address.href === "https://localhost/jskit-bundle.json") return Response.json({ version: "3.0.0.4" });
    if (address.pathname === "/api/mobile/bundles/current") return Response.json({ status: "upToDate" });
    return Response.json({ ok: true });
  };

  let mobile = null;
  const runtime = createCapabilityRuntime({
    inputs: { "client.components": { register() {} } },
    providers: [
      MobileCapacitorClientProvider,
      defineProvider({ id: "test.mobile.capacitor.bundle-probe", requires: { mobile: "client.mobile" }, setup(capabilities) { mobile = capabilities.mobile; return {}; } })
    ]
  });

  try {
    await runtime.start();
    // The app's page, served from the shell's own address; the live updates follow its visibility.
    const page = { baseURI: "https://localhost/index.html", visibilityState: "visible", addEventListener() {}, removeEventListener() {} };
    Object.defineProperty(globalThis, "document", { value: page, configurable: true, writable: true });
    await mobile.liveUpdates.start();
    await globalThis.fetch("/api/session");

    assert.equal(requested[0].url, "https://localhost/jskit-bundle.json", "the bundle file beside the screens is read first");
    const check = new URL(requested[1].url);
    assert.equal(check.searchParams.get("bundleVersion"), "3.0.0.4", "the live update check names the running bundle");
    const session = requested.at(-1);
    assert.equal(session.url, "http://127.0.0.1:3000/api/session");
    assert.deepEqual(
      [session.headers["x-jskit-platform"], session.headers["x-jskit-app-version"], session.headers["x-jskit-bundle-version"]],
      ["android", "3.0", "3.0.0.4"]
    );
    await runtime.shutdown();
  } finally {
    globalThis.Capacitor = saved.Capacitor;
    globalThis.CapacitorCustomPlatform = saved.CapacitorCustomPlatform;
    globalThis.__JSKIT_CLIENT_APP_CONFIG__ = saved.config;
    globalThis.fetch = saved.fetch;
    if (saved.document) Object.defineProperty(globalThis, "document", saved.document);
    else delete globalThis.document;
  }
});
