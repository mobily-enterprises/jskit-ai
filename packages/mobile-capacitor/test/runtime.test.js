import assert from "node:assert/strict";
import test from "node:test";
import {
  createGlobalCapacitorAppAdapter,
  createNoopCapacitorAppAdapter,
  resolveCapacitorAppPlugin
} from "../src/client/runtime/globalCapacitorAppAdapter.js";
import { createMobileCapacitorRuntime } from "../src/client/runtime/mobileCapacitorRuntime.js";
import { createAppShell } from "../src/client/native/appShell.js";
import { createFakeCapacitorBridge, createFakeListenerPlugin } from "../src/client/native/testing.js";
import { WEB_BRIDGE, loadCapacitorBridge } from "../src/client/native/pluginInterface.js";

const WEB_APP_SHELL = createAppShell({ bridge: createFakeCapacitorBridge({ platform: "web" }) });
import {
  createCapacitorAwareFetch,
  isCapacitorApiRequestTarget,
  resolveCapacitorAbsoluteHttpUrl
} from "../src/client/runtime/apiRequestClient.js";
import {
  createCapacitorAwareOAuthLaunchClient,
  resolveCapacitorLaunchUrl
} from "../src/client/runtime/oauthLaunchClient.js";

test("createNoopCapacitorAppAdapter returns a stable disabled adapter", async () => {
  const adapter = createNoopCapacitorAppAdapter();

  assert.equal(adapter.available, false);
  assert.equal(await adapter.getInitialLaunchUrl(), "");
  assert.equal(typeof adapter.subscribeToLaunchUrls(() => {}), "function");
  assert.equal(typeof adapter.subscribeToBackButton(() => {}), "function");
  assert.equal(await adapter.exitApp(), false);
});

test("createGlobalCapacitorAppAdapter reads launch URLs from a Capacitor App plugin", async () => {
  const listeners = new Map();
  let exitCalls = 0;
  const adapter = createGlobalCapacitorAppAdapter({
    appPlugin: {
      async getLaunchUrl() {
        return {
          url: "convict://w/acme"
        };
      },
      addListener(eventName, handler) {
        listeners.set(eventName, handler);
        return {
          remove() {
            listeners.delete(eventName);
          }
        };
      },
      async exitApp() {
        exitCalls += 1;
      }
    }
  });

  assert.equal(adapter.available, true);
  assert.equal(await adapter.getInitialLaunchUrl(), "convict://w/acme");

  const urls = [];
  const unsubscribe = adapter.subscribeToLaunchUrls((url) => {
    urls.push(url);
  });
  listeners.get("appUrlOpen")({
    url: "convict://auth/login?code=abc"
  });
  assert.deepEqual(urls, ["convict://auth/login?code=abc"]);

  const backEvents = [];
  const unsubscribeBack = adapter.subscribeToBackButton((event) => {
    backEvents.push(event);
  });
  listeners.get("backButton")({
    canGoBack: true
  });
  assert.deepEqual(backEvents, [
    {
      canGoBack: true
    }
  ]);
  assert.equal(await adapter.exitApp(), true);
  assert.equal(exitCalls, 1);

  unsubscribe();
  unsubscribeBack();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(listeners.has("appUrlOpen"), false);
  assert.equal(listeners.has("backButton"), false);
});

test("createGlobalCapacitorAppAdapter is the disabled adapter when the page has no App plugin", async () => {
  const adapter = createGlobalCapacitorAppAdapter({ globalObject: {} });

  assert.equal(adapter.available, false);
  assert.equal(await adapter.exitApp(), false);
});

test("createGlobalCapacitorAppAdapter finds the plugin under Capacitor.Plugins or Capacitor", () => {
  const appPlugin = { addListener() {} };

  assert.equal(resolveCapacitorAppPlugin({ Capacitor: { Plugins: { App: appPlugin } } }), appPlugin);
  assert.equal(resolveCapacitorAppPlugin({ Capacitor: { App: appPlugin } }), appPlugin);
  assert.equal(resolveCapacitorAppPlugin({}), null);
});

test("createGlobalCapacitorAppAdapter works with a plugin that has only some of its functions", async () => {
  const listening = createGlobalCapacitorAppAdapter({
    appPlugin: {
      addListener() {
        return { remove() {} };
      }
    }
  });
  assert.equal(listening.available, true);
  assert.equal(await listening.getInitialLaunchUrl(), "");
  assert.equal(await listening.exitApp(), false);

  const launching = createGlobalCapacitorAppAdapter({
    appPlugin: {
      async getLaunchUrl() {
        return { url: " convict://w/acme " };
      }
    }
  });
  assert.equal(launching.available, true);
  assert.equal(await launching.getInitialLaunchUrl(), "convict://w/acme");
  assert.equal(typeof launching.subscribeToLaunchUrls(() => {}), "function");
  assert.equal(typeof launching.subscribeToBackButton(() => {}), "function");

  const empty = createGlobalCapacitorAppAdapter({ appPlugin: {} });
  assert.equal(empty.available, false);
});

test("createGlobalCapacitorAppAdapter removes a listener that arrives after its subscription was disposed", async () => {
  const removed = [];
  let fire = null;
  const adapter = createGlobalCapacitorAppAdapter({
    appPlugin: {
      async addListener(eventName, handler) {
        fire = handler;
        return {
          remove() {
            removed.push(eventName);
          }
        };
      }
    }
  });

  const urls = [];
  const unsubscribe = adapter.subscribeToLaunchUrls((url) => {
    urls.push(url);
  });
  unsubscribe();
  fire({ url: "convict://w/acme" });
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(urls, []);
  assert.deepEqual(removed, ["appUrlOpen"]);
});

test("inside the shell a sign-in starts in JSON, opens the provider in Capacitor Browser and holds the attempt key once", async () => {
  const openCalls = [];
  const fetched = [];
  const launchClient = createCapacitorAwareOAuthLaunchClient({
    adapter: {
      available: true
    },
    apiBaseUrl: "https://api.example.com",
    browserPlugin: {
      async open(input = {}) {
        openCalls.push(input);
      }
    },
    fetchImpl: async (url, init) => {
      fetched.push([url, init.headers["x-jskit-client"]]);
      return new Response(JSON.stringify({ provider: "google", returnTo: "/w/acme", url: "https://accounts.example.com/authorize?state=s", attempt: "key-1" }), { status: 200 });
    }
  });

  const opened = await launchClient.open({
    url: "/api/oauth/google/start?returnTo=%2Fw%2Facme"
  });

  assert.equal(opened, true);
  assert.deepEqual(fetched, [["https://api.example.com/api/oauth/google/start?returnTo=%2Fw%2Facme", "app"]]);
  assert.deepEqual(openCalls, [{ url: "https://accounts.example.com/authorize?state=s" }]);
  assert.equal(launchClient.takeAttempt(), "key-1");
  assert.equal(launchClient.takeAttempt(), "", "the key is handed over once");

  const refused = createCapacitorAwareOAuthLaunchClient({
    adapter: { available: true },
    apiBaseUrl: "https://api.example.com",
    browserPlugin: { async open() { assert.fail("nothing opens when the start is refused"); } },
    fetchImpl: async () => new Response(JSON.stringify({ error: "This sign-in provider is not available." }), { status: 400 })
  });
  await assert.rejects(refused.open({ url: "/api/oauth/nope/start" }), { status: 400 });
});

test("resolveCapacitorLaunchUrl requires apiBaseUrl for relative shell launches", () => {
  assert.throws(
    () => resolveCapacitorLaunchUrl("/api/oauth/google/start?returnTo=%2Fw%2Facme", ""),
    /config\.mobile\.apiBaseUrl is required/
  );
});

test("resolveCapacitorAbsoluteHttpUrl resolves relative API URLs against apiBaseUrl", () => {
  assert.equal(
    resolveCapacitorAbsoluteHttpUrl("/api/session", "http://127.0.0.1:3000"),
    "http://127.0.0.1:3000/api/session"
  );
});

test("isCapacitorApiRequestTarget only rewrites known server endpoints", () => {
  assert.equal(isCapacitorApiRequestTarget("/api/session"), true);
  assert.equal(isCapacitorApiRequestTarget("/socket.io/?EIO=4"), true);
  assert.equal(isCapacitorApiRequestTarget("https://localhost/api/session"), false);
  assert.equal(isCapacitorApiRequestTarget("https://localhost/socket.io/?EIO=4"), false);
  assert.equal(isCapacitorApiRequestTarget("/assets/index.js"), false);
  assert.equal(isCapacitorApiRequestTarget("assets/index.js"), false);
});

test("createCapacitorAwareFetch rewrites relative API requests inside the shell", async () => {
  const calls = [];
  const wrappedFetch = createCapacitorAwareFetch({
    fetchImpl: async (url, options) => {
      calls.push({
        url,
        options
      });
      return {
        ok: true
      };
    },
    adapter: {
      available: true
    },
    apiBaseUrl: "http://127.0.0.1:3000"
  });

  await wrappedFetch("/api/session", {
    method: "GET"
  });
  await wrappedFetch("/socket.io/?EIO=4&transport=polling");
  await wrappedFetch("/assets/index.js");

  assert.deepEqual(calls, [
    {
      url: "http://127.0.0.1:3000/api/session",
      options: {
        method: "GET"
      }
    },
    {
      url: "http://127.0.0.1:3000/socket.io/?EIO=4&transport=polling",
      options: undefined
    },
    {
      url: "/assets/index.js",
      options: undefined
    }
  ]);
});

test("createCapacitorAwareOAuthLaunchClient falls back to browser navigation outside the shell", async () => {
  const assignedTargets = [];
  const launchClient = createCapacitorAwareOAuthLaunchClient({
    adapter: {
      available: false
    },
    location: {
      assign(target) {
        assignedTargets.push(target);
      }
    }
  });

  const opened = await launchClient.open({
    url: "/api/oauth/google/start?returnTo=%2Fw%2Facme"
  });

  assert.equal(opened, true);
  assert.deepEqual(assignedTargets, [
    "/api/oauth/google/start?returnTo=%2Fw%2Facme"
  ]);
});

test("createCapacitorAwareOAuthLaunchClient refuses to navigate outside a browser", async () => {
  const launchClient = createCapacitorAwareOAuthLaunchClient({
    appShell: WEB_APP_SHELL,
    adapter: createNoopCapacitorAppAdapter()
  });

  await assert.rejects(
    launchClient.open({ url: "/api/oauth/google/start" }),
    (error) => error.messageCode === "mobile.oauth.browserUnavailable"
  );
});

test("mobile capacitor runtime routes an auth callback as it came when the application has no auth", async () => {
  const replaceCalls = [];
  const runtime = createMobileCapacitorRuntime({
    router: {
      currentRoute: {
        value: {
          fullPath: "/home"
        }
      },
      async replace(target) {
        replaceCalls.push(target);
      }
    },
    mobileConfig: {
      enabled: true,
      auth: {
        customScheme: "convict",
        callbackPath: "/auth/login"
      }
    },
    adapter: createNoopCapacitorAppAdapter()
  });

  const targetPath = await runtime.applyIncomingUrl("convict://auth/login?code=abc", "launch-event");

  assert.equal(targetPath, "/auth/login?code=abc");
  assert.deepEqual(replaceCalls, ["/auth/login?code=abc"]);
});

test("mobile capacitor runtime routes an initial launch URL through kernel mobile routing", async () => {
  const replaceCalls = [];
  const runtime = createMobileCapacitorRuntime({
    router: {
      currentRoute: {
        value: {
          fullPath: "/home"
        }
      },
      async replace(target) {
        replaceCalls.push(target);
      }
    },
    mobileConfig: {
      enabled: true,
      auth: {
        customScheme: "convict"
      }
    },
    appShell: WEB_APP_SHELL,
    adapter: {
      available: true,
      async getInitialLaunchUrl() {
        return "convict://w/acme";
      },
      subscribeToLaunchUrls() {
        return () => {};
      },
      subscribeToBackButton() {
        return () => {};
      }
    }
  });

  const targetPath = await runtime.initialize();

  assert.equal(targetPath, "/w/acme");
  assert.deepEqual(replaceCalls, ["/w/acme"]);
  assert.deepEqual(runtime.getState(), {
    initialized: true,
    available: true,
    enabled: true,
    lastAppliedPath: "/w/acme"
  });
});

test("mobile capacitor runtime waits for auth guard initialization before applying launch routing", async () => {
  const order = [];
  const replaceCalls = [];
  const runtime = createMobileCapacitorRuntime({
    router: {
      currentRoute: {
        value: {
          fullPath: "/home"
        }
      },
      async replace(target) {
        order.push(`router.replace:${target}`);
        replaceCalls.push(target);
      }
    },
    mobileConfig: {
      enabled: true,
      auth: {
        customScheme: "convict"
      }
    },
    appShell: WEB_APP_SHELL,
    adapter: {
      available: true,
      async getInitialLaunchUrl() {
        order.push("adapter.getInitialLaunchUrl");
        return "convict://w/acme";
      },
      subscribeToLaunchUrls() {
        return () => {};
      },
      subscribeToBackButton() {
        return () => {};
      }
    },
    authGuardRuntime: {
      async initialize() {
        order.push("auth.initialize:start");
        await Promise.resolve();
        order.push("auth.initialize:end");
        return {
          authenticated: true
        };
      },
      async refresh() {
        order.push("auth.refresh");
        return {
          authenticated: true
        };
      },
      getState() {
        return {
          authenticated: true,
          oauthDefaultProvider: "google"
        };
      }
    }
  });

  const targetPath = await runtime.initialize();

  assert.equal(targetPath, "/w/acme");
  assert.deepEqual(replaceCalls, ["/w/acme"]);
  assert.deepEqual(order, [
    "auth.initialize:start",
    "auth.initialize:end",
    "adapter.getInitialLaunchUrl",
    "router.replace:/w/acme"
  ]);
});

test("mobile capacitor runtime resolves successful auth callbacks to the returned destination", async () => {
  const replaceCalls = [];
  const runtime = createMobileCapacitorRuntime({
    router: {
      currentRoute: {
        value: {
          fullPath: "/w/acme/settings"
        }
      },
      async replace(target) {
        replaceCalls.push(target);
      }
    },
    mobileConfig: {
      enabled: true,
      auth: {
        customScheme: "convict",
        callbackPath: "/auth/login"
      }
    },
    appShell: WEB_APP_SHELL,
    adapter: {
      available: true,
      async getInitialLaunchUrl() {
        return "";
      },
      subscribeToLaunchUrls() {
        return () => {};
      }
    },
    placementRuntime: {
      getContext() {
        return {
          surfaceConfig: {
            defaultSurfaceId: "app"
          }
        };
      }
    },
    authGuardRuntime: {
      async initialize() {
        return {
          authenticated: true
        };
      },
      getState() {
        return {
          oauthDefaultProvider: "google"
        };
      },
      async refresh() {
        return {
          authenticated: true
        };
      }
    },
    authCallbackCompleter: {
      async completeFromUrl(input) {
        assert.equal(input.url, "convict://auth/login?code=abc");
        assert.equal(input.fallbackReturnTo, "/w/acme/settings");
        assert.equal(input.defaultProvider, "google");
        assert.equal(typeof input.refreshSession, "function");
        return {
          handled: true,
          completed: true,
          returnTo: "/w/acme/workouts/2026-05-07"
        };
      }
    }
  });

  const targetPath = await runtime.applyIncomingUrl("convict://auth/login?code=abc", "launch-event");

  assert.equal(targetPath, "/w/acme/workouts/2026-05-07");
  assert.deepEqual(replaceCalls, ["/w/acme/workouts/2026-05-07"]);
});

test("mobile capacitor runtime falls back to the normalized callback route when auth completion does not finish", async () => {
  const replaceCalls = [];
  const runtime = createMobileCapacitorRuntime({
    router: {
      currentRoute: {
        value: {
          fullPath: "/home"
        }
      },
      async replace(target) {
        replaceCalls.push(target);
      }
    },
    mobileConfig: {
      enabled: true,
      auth: {
        customScheme: "convict",
        callbackPath: "/auth/login"
      }
    },
    appShell: WEB_APP_SHELL,
    adapter: {
      available: true,
      async getInitialLaunchUrl() {
        return "";
      },
      subscribeToLaunchUrls() {
        return () => {};
      }
    },
    authCallbackCompleter: {
      async completeFromUrl() {
        return {
          handled: true,
          completed: false,
          errorMessage: "OAuth provider is missing from callback."
        };
      }
    }
  });

  const targetPath = await runtime.applyIncomingUrl("convict://auth/login?code=abc", "launch-event");

  assert.equal(targetPath, "/auth/login?code=abc");
  assert.deepEqual(replaceCalls, ["/auth/login?code=abc"]);
});

test("mobile capacitor runtime uses the Capacitor back button to go back or exit", async () => {
  const replaceCalls = [];
  const backCalls = [];
  let backButtonHandler = null;
  let exitCalls = 0;
  const runtime = createMobileCapacitorRuntime({
    router: {
      currentRoute: {
        value: {
          fullPath: "/w/acme/workouts/2026-05-07"
        }
      },
      async replace(target) {
        replaceCalls.push(target);
      },
      back() {
        backCalls.push("back");
      }
    },
    mobileConfig: {
      enabled: true,
      auth: {
        customScheme: "convict"
      }
    },
    appShell: WEB_APP_SHELL,
    adapter: {
      available: true,
      async getInitialLaunchUrl() {
        return "";
      },
      subscribeToLaunchUrls() {
        return () => {};
      },
      subscribeToBackButton(handler) {
        backButtonHandler = handler;
        return () => {
          backButtonHandler = null;
        };
      },
      async exitApp() {
        exitCalls += 1;
        return true;
      }
    }
  });

  await runtime.initialize();
  await backButtonHandler({
    canGoBack: true
  });
  await backButtonHandler({
    canGoBack: false
  });

  assert.deepEqual(replaceCalls, []);
  assert.deepEqual(backCalls, ["back"]);
  assert.equal(exitCalls, 1);

  runtime.dispose();
  assert.equal(backButtonHandler, null);
});

function createRuntimeWithBack({ appShell = WEB_APP_SHELL } = {}) {
  const calls = [];
  let backButtonHandler = null;
  const runtime = createMobileCapacitorRuntime({
    router: {
      currentRoute: { value: { fullPath: "/home" } },
      async replace() {},
      back() {
        calls.push("history.back");
      }
    },
    mobileConfig: { enabled: true, auth: { customScheme: "convict" } },
    appShell,
    adapter: {
      available: true,
      async getInitialLaunchUrl() {
        return "";
      },
      subscribeToLaunchUrls() {
        return () => {};
      },
      subscribeToBackButton(handler) {
        backButtonHandler = handler;
        return () => {};
      },
      async exitApp() {
        calls.push("exit");
        return true;
      }
    }
  });
  return { runtime, calls, pressBack: (canGoBack) => backButtonHandler({ canGoBack }) };
}

test("the back button closes the newest open dialog first, then goes back, then leaves the app", async () => {
  const { runtime, calls, pressBack } = createRuntimeWithBack();
  await runtime.initialize();
  const removeOuter = runtime.onBack(() => calls.push("close outer dialog"));
  const removeInner = runtime.onBack(() => calls.push("close inner dialog"));

  await pressBack(true);
  removeInner();
  await pressBack(true);
  removeOuter();
  await pressBack(true);
  await pressBack(false);

  assert.deepEqual(calls, ["close inner dialog", "close outer dialog", "history.back", "exit"]);
});

test("resume handlers catch up when the app returns to the foreground, pause handlers when it leaves", async () => {
  const app = createFakeListenerPlugin({ async exitApp() {} });
  const splashScreen = { hidden: 0, async hide() { this.hidden += 1; } };
  const appShell = createAppShell({
    bridge: createFakeCapacitorBridge({ platform: "android", plugins: { App: app, SplashScreen: splashScreen } }),
    systemBars: { async setStyle() {} }
  });
  const { runtime } = createRuntimeWithBack({ appShell });
  const events = [];
  runtime.onResume(() => events.push("resume"));
  const removePause = runtime.onPause(() => events.push("pause"));

  await runtime.initialize();
  await Promise.resolve();
  assert.equal(splashScreen.hidden, 1, "the splash screen goes once the first route is in place");

  app.emit("appStateChange", { isActive: true });
  app.emit("appStateChange", { isActive: false });
  app.emit("appStateChange", { isActive: false });
  app.emit("appStateChange", { isActive: true });
  removePause();
  app.emit("appStateChange", { isActive: false });
  app.emit("appStateChange", { isActive: true });

  assert.deepEqual(events, ["pause", "resume", "resume"]);
  runtime.dispose();
  await Promise.resolve();
  assert.equal(app.listens("appStateChange"), false);
});

test("the app shell maps the phone's plugins and does the web's thing on the web", async () => {
  const calls = [];
  const keyboard = createFakeListenerPlugin();
  const shell = createAppShell({
    bridge: createFakeCapacitorBridge({
      platform: "ios",
      plugins: {
        Keyboard: keyboard,
        Haptics: { async impact(options) { calls.push(["impact", options]); } },
        Share: { async share(content) { calls.push(["share", content]); } }
      }
    }),
    systemBars: { async setStyle(options) { calls.push(["bars", options]); } }
  });
  const heights = [];
  shell.onKeyboard((height) => heights.push(height));
  await Promise.resolve();
  keyboard.emit("keyboardWillShow", { keyboardHeight: 300 });
  keyboard.emit("keyboardWillHide");
  await shell.haptic("medium");
  assert.equal(await shell.share({ text: "hi" }), true);
  await shell.setBarsContent("light");

  assert.equal(shell.native, true);
  assert.deepEqual(heights, [300, 0]);
  assert.deepEqual(calls, [["impact", { style: "MEDIUM" }], ["share", { text: "hi" }], ["bars", { style: "DARK" }]]);
  assert.equal(await shell.exit(), false, "without the App plugin the app cannot leave itself");

  const missingShare = createAppShell({ bridge: createFakeCapacitorBridge({ platform: "android" }), systemBars: { async setStyle() {} } });
  await assert.rejects(missingShare.share({ text: "hi" }), /@capacitor\/share/u, "a missing plugin names the package to install");

  assert.equal(WEB_APP_SHELL.native, false);
  assert.equal(await WEB_APP_SHELL.share({ text: "hi" }), false, "outside a browser with a share sheet nothing opens");
  await WEB_APP_SHELL.setBarsContent("dark");
  await WEB_APP_SHELL.hideSplash();
});

test("a web page gets the web's bridge without Capacitor's runtime, and a native app's shell gets Capacitor's", async () => {
  assert.equal(await loadCapacitorBridge({ globalObject: {} }), WEB_BRIDGE);
  assert.equal(await loadCapacitorBridge({ globalObject: { Capacitor: { isNativePlatform: () => false } } }), WEB_BRIDGE);
  assert.equal(WEB_BRIDGE.getPlatform(), "web");
  assert.equal(WEB_BRIDGE.convertFileSrc("file:///photo.jpg"), "file:///photo.jpg");

  const nativeBridge = await loadCapacitorBridge({ globalObject: { Capacitor: { isNativePlatform: () => true } } });
  assert.notEqual(nativeBridge, WEB_BRIDGE);
  assert.equal(typeof nativeBridge.systemBars?.setStyle, "function", "Capacitor's System Bars plugin comes with it");
});

test("app API requests carry the app's version headers and a 426 reports that an update is required", async () => {
  const sent = [];
  let updateRequired = 0;
  const fetchImpl = async (input, init) => {
    sent.push({ url: String(input), headers: Object.fromEntries(new Headers(init.headers)) });
    return new Response("{}", { status: sent.length === 2 ? 426 : 200 });
  };
  const capacitorFetch = createCapacitorAwareFetch({
    fetchImpl,
    adapter: { available: true },
    apiBaseUrl: "https://api.example.com",
    appHeaders: { "x-jskit-platform": "ios", "x-jskit-app-version": "2.3.0" },
    onUpdateRequired: () => {
      updateRequired += 1;
    }
  });

  await capacitorFetch("/api/session", { headers: { accept: "application/json" } });
  const refused = await capacitorFetch("/api/things");

  assert.equal(refused.status, 426);
  assert.equal(updateRequired, 1);
  assert.deepEqual(sent[0], {
    url: "https://api.example.com/api/session",
    headers: { accept: "application/json", "x-jskit-app-version": "2.3.0", "x-jskit-platform": "ios" }
  });
});

test("a 426 says which update it asks for: the bundle's when the server names it, the store's otherwise", async () => {
  const updates = [];
  let bundleVersion = "";
  const answers = [new Headers({ "x-jskit-update-required": "bundle" }), new Headers({ "x-jskit-update-required": "native" }), new Headers()];
  const sentVersions = [];
  const capacitorFetch = createCapacitorAwareFetch({
    fetchImpl: async (input, init) => {
      sentVersions.push(new Headers(init.headers).get("x-jskit-bundle-version"));
      return new Response("{}", { status: 426, headers: answers.shift() });
    },
    adapter: { available: true },
    apiBaseUrl: "https://api.example.com",
    appHeaders: { "x-jskit-platform": "ios", get "x-jskit-bundle-version"() { return bundleVersion; } },
    onUpdateRequired: (update) => updates.push(update)
  });
  await capacitorFetch("/api/things");
  bundleVersion = "2.3.0.7";
  await capacitorFetch("/api/things");
  await capacitorFetch("/api/things");
  assert.deepEqual(updates, ["bundle", "native", "native"]);
  assert.deepEqual(sentVersions, ["", "2.3.0.7", "2.3.0.7"], "the bundle's version once the app has read it");
});

test("the app shell opens Google Play's in-app update, else the store page, and falls back to the app launcher", async () => {
  const calls = [];
  const appUpdate = (updateAvailability) => ({
    async getAppUpdateInfo() {
      return { updateAvailability, immediateUpdateAllowed: true };
    },
    async performImmediateUpdate() {
      calls.push("play in-app update");
    },
    async openAppStore(options) {
      calls.push(["store", options]);
    }
  });
  const shellOn = (platform, plugins) => createAppShell({
    bridge: createFakeCapacitorBridge({ platform, plugins }),
    systemBars: { async setStyle() {} }
  });
  const store = { appStoreId: "123456789", packageName: "com.example.app" };

  await shellOn("android", { AppUpdate: appUpdate(2) }).openStore(store);
  await shellOn("android", { AppUpdate: appUpdate(1) }).openStore(store);
  await shellOn("ios", { AppUpdate: appUpdate(0) }).openStore(store);
  await shellOn("ios", { AppLauncher: { async openUrl(options) { calls.push(["launch", options.url]); } } }).openStore(store);
  await shellOn("android", { AppLauncher: { async openUrl(options) { calls.push(["launch", options.url]); } } }).openStore(store);
  await assert.rejects(shellOn("ios", {}).openStore(store), /@capawesome\/capacitor-app-update/u);

  assert.deepEqual(calls, [
    "play in-app update",
    ["store", { androidPackageName: "com.example.app" }],
    ["store", { appId: "123456789" }],
    ["launch", "itms-apps://apps.apple.com/app/id123456789"],
    ["launch", "market://details?id=com.example.app"]
  ]);
});

test("mobile capacitor runtime opens a tapped app shortcut's path, ignores one with none, and stops listening on dispose", async () => {
  const pushed = [];
  let tap = null;
  let unsubscribed = 0;
  const runtime = createMobileCapacitorRuntime({
    router: {
      currentRoute: { value: { fullPath: "/home" } },
      async replace() {},
      async push(target) {
        pushed.push(target);
      }
    },
    mobileConfig: { enabled: true, auth: { customScheme: "convict" } },
    appShell: WEB_APP_SHELL,
    adapter: createNoopCapacitorAppAdapter(),
    appShortcuts: {
      available: true,
      async set() {},
      onShortcut(handler) {
        tap = handler;
        return () => {
          unsubscribed += 1;
        };
      }
    }
  });

  await runtime.initialize();
  tap({ id: "new", path: "/messages/new" });
  tap({ id: "unknown", path: "" });
  assert.deepEqual(pushed, ["/messages/new"]);
  runtime.dispose();
  assert.equal(unsubscribed, 1);
});
