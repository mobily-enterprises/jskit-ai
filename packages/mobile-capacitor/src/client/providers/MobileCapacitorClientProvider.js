import { defineAsyncComponent, h, readonly, ref } from "vue";
import { defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { getClientAppConfig, pageHasUnsavedEdits, resolveMobileConfig } from "@jskit-ai/kernel/client";
import { createAppShell } from "../native/appShell.js";
import { loadCapacitorBridge, nativePlugin } from "../native/pluginInterface.js";
import { createGlobalCapacitorAppAdapter } from "../runtime/globalCapacitorAppAdapter.js";
import { NO_APP_HEADERS, createCapacitorAwareFetch, resolveCapacitorAbsoluteHttpUrl } from "../runtime/apiRequestClient.js";
import { createMobileCapacitorRuntime } from "../runtime/mobileCapacitorRuntime.js";
import { SHARE_TARGET, createShareIn } from "../native/shareIn.js";
import { WIDGET_BRIDGE, createSharedStore } from "../native/sharedStore.js";
import { LIVE_ACTIVITIES, createLiveActivities } from "../native/liveActivities.js";
import { APP_SHORTCUTS, createAppShortcuts } from "../native/appShortcuts.js";
import { createShareInbox } from "../runtime/shareIn.js";
import { createCapacitorAwareOAuthLaunchClient } from "../runtime/oauthLaunchClient.js";
import { LIVE_UPDATE, createLiveUpdate } from "../native/liveUpdate.js";
import { createLiveUpdateRuntime } from "../runtime/liveUpdateRuntime.js";
import { APP_HEADERS } from "../../shared/appHeaders.js";

const GLOBAL_FETCH_RESTORE_KEY = Symbol.for("jskit.mobile.capacitor.restoreFetch");

function keepPageFetch() {}

/**
 * Inside a Capacitor shell, sends the page's relative API requests to the application's server.
 * @param {object} options
 * @param {import("../types.js").CapacitorAppAdapter} options.adapter
 * @param {string} [options.apiBaseUrl]
 * @param {typeof globalThis} [options.globalObject]
 * @returns {() => void} Puts the page's own fetch back.
 */
/** The app's own native version: config.mobile.ios.version or android.versionName. */
function nativeVersionOf(appShell, config) {
  return appShell.platform === "ios" ? config.ios.version : config.android.versionName;
}

/**
 * The headers every API request from the app carries: its native version and platform, and the version of the bundle
 * it runs once read, which the server's version floors read. A web page sends none.
 * @param {import("../types.js").AppShell} appShell
 * @param {import("../types.js").MobileConfig} config
 * @param {{ version: string }} bundle The running bundle, whose version is read at startup.
 * @returns {Record<string, string>}
 */
function appVersionHeaders(appShell, config, bundle) {
  if (!appShell.native) {
    return NO_APP_HEADERS;
  }
  return {
    [APP_HEADERS.platform]: appShell.platform,
    [APP_HEADERS.appVersion]: nativeVersionOf(appShell, config),
    get [APP_HEADERS.bundleVersion]() {
      return bundle.version;
    }
  };
}

/** `config.mobile.liveUpdate`: the channel, the bundle key's public half, and how long away before a resume applies. */
function liveUpdateSettings() {
  const settings = getClientAppConfig().mobile?.liveUpdate || {};
  const minutes = Number(settings.resumeAfterMinutes);
  return Object.freeze({
    channel: String(settings.channel || "production"),
    publicKey: String(settings.publicKey || ""),
    resumeAfterMinutes: Number.isFinite(minutes) && minutes >= 0 ? minutes : 15
  });
}

/** The running bundle's version, from the jskit-bundle.json `jskit build --mobile` puts beside its screens. */
async function readBundleFile() {
  // readable-check: allow no-raw-network - platform object: reads the running bundle's own jskit-bundle.json from the app's local files; no server
  const response = await globalThis.fetch(new URL("jskit-bundle.json", globalThis.document?.baseURI).href);
  return String((await response.json())?.version || "");
}

/**
 * @param {object} options
 * @param {import("../types.js").CapacitorAppAdapter} options.adapter
 * @param {string} [options.apiBaseUrl]
 * @param {Record<string, string>} [options.appHeaders]
 * @param {() => void} [options.onUpdateRequired]
 * @param {typeof globalThis} [options.globalObject]
 */
function installCapacitorAwareGlobalFetch({ adapter, apiBaseUrl = "", appHeaders, onUpdateRequired, globalObject = globalThis }) {
  if (adapter.available !== true) {
    return keepPageFetch;
  }
  if (globalObject[GLOBAL_FETCH_RESTORE_KEY]) {
    return globalObject[GLOBAL_FETCH_RESTORE_KEY];
  }

  const originalFetch = globalObject.fetch;
  const wrappedFetch = createCapacitorAwareFetch({
    fetchImpl: (...args) => originalFetch(...args),
    adapter,
    apiBaseUrl,
    appHeaders,
    onUpdateRequired
  });
  globalObject.fetch = wrappedFetch;

  const restore = () => {
    if (globalObject.fetch === wrappedFetch) {
      globalObject.fetch = originalFetch;
    }
    if (globalObject[GLOBAL_FETCH_RESTORE_KEY] === restore) {
      delete globalObject[GLOBAL_FETCH_RESTORE_KEY];
    }
  };
  globalObject[GLOBAL_FETCH_RESTORE_KEY] = restore;
  return restore;
}

const MobileCapacitorClientProvider = defineProvider({
  id: "mobile.capacitor.client",
  requires: {
    components: "client.components"
  },
  provides: {
    mobile: "client.mobile"
  },
  /** @param {{ components: import("@jskit-ai/kernel/client/types").ClientComponents }} capabilities */
  async setup({ components }) {
    // Capacitor's runtime loads only inside a native app; a web page gets the web's bridge without it.
    const bridge = await loadCapacitorBridge();
    const adapter = createGlobalCapacitorAppAdapter();
    const appShell = createAppShell({ bridge });
    const config = resolveMobileConfig(getClientAppConfig());
    const updateRequired = ref(false);
    const bundle = { version: "" };
    const liveUpdate = createLiveUpdate({ plugin: nativePlugin(bridge, LIVE_UPDATE) });
    const liveUpdates = createLiveUpdateRuntime({
      liveUpdate,
      appShell,
      settings: liveUpdateSettings(),
      platform: appShell.platform,
      nativeVersion: nativeVersionOf(appShell, config),
      async readRunningVersion() {
        bundle.version = await readBundleFile();
        return bundle.version;
      },
      // readable-check: allow no-raw-network - platform object: the app-aware fetch this provider installs, which sends a server path to the app's server with its headers
      fetchServer: (path, init) => globalThis.fetch(path, init),
      serverAddress: (path) => resolveCapacitorAbsoluteHttpUrl(path, config.apiBaseUrl),
      hasUnsavedEdits: pageHasUnsavedEdits,
      onNativeUpdateRequired: () => {
        updateRequired.value = true;
      },
      now: () => Date.now(),
      logger: console
    });
    const restoreFetch = installCapacitorAwareGlobalFetch({
      adapter,
      apiBaseUrl: config.apiBaseUrl,
      appHeaders: appVersionHeaders(appShell, config, bundle),
      onUpdateRequired: (update) => {
        if (update === "bundle") {
          void liveUpdates.forceUpdate();
        } else {
          updateRequired.value = true;
        }
      }
    });
    // Not frozen: updateRequired is Vue state, which reactive() and proxyRefs() need extensible.
    const mobile = {
      adapter,
      appShell,
      // A device plugin the app installed, by its native name, for other packages' interfaces; null on the web.
      nativePlugin: (name) => nativePlugin(bridge, name),
      // A native file path (a photo, a scan, a shared file) as a URL the page can read.
      fileUrl: (path) => bridge.convertFileSrc(path),
      // What other apps share into this one (`mobile.shareIn`); the runtime's share inbox holds it for the app's page.
      shareIn: createShareIn({
        plugin: nativePlugin(bridge, SHARE_TARGET),
        fileUrl: (path) => bridge.convertFileSrc(path),
        // readable-check: allow no-raw-network - platform object: it reads a file another app shared onto the device, never the server
        fetchImpl: (url) => globalThis.fetch(url),
        logger: console
      }),
      // Small values for the app's widgets and intents (config.mobile.sharedStore: group, androidWidgets).
      sharedStore: createSharedStore({
        plugin: nativePlugin(bridge, WIDGET_BRIDGE),
        platform: appShell.platform,
        settings: sharedStoreSettings()
      }),
      liveActivities: createLiveActivities({ plugin: nativePlugin(bridge, LIVE_ACTIVITIES), platform: appShell.platform }),
      appShortcuts: createAppShortcuts({ plugin: nativePlugin(bridge, APP_SHORTCUTS) }),
      // The app's live bundles (mobile-live-updates-core on the server): the plugin's interface, and the runtime that
      // checks, downloads and applies them.
      liveUpdate,
      liveUpdates,
      config,
      updateRequired: readonly(updateRequired),
      oauthLaunch: createCapacitorAwareOAuthLaunchClient({
        adapter,
        apiBaseUrl: config.apiBaseUrl
      }),
      restoreFetch
    };
    // Loaded only when it first renders, so the screen and Vuetify's dialog stay out of every page's first load.
    components.register("mobile.web.update-required", defineAsyncComponent(async () => {
      const { default: AppUpdateRequired } = await import("../components/AppUpdateRequired.vue");
      return { render: () => h(AppUpdateRequired, { mobile }) };
    }));
    // The "Updating…" screen while a bundle below the server's floor is replaced.
    components.register("mobile.web.updating", defineAsyncComponent(async () => {
      const { default: AppUpdating } = await import("../components/AppUpdating.vue");
      return { render: () => h(AppUpdating, { mobile }) };
    }));
    return { mobile };
  },
  /**
   * @param {unknown} _dependencies
   * @param {{ outputs: { mobile: import("../types.js").MobileCapability } }} lifecycle
   */
  shutdown(_dependencies, { outputs }) {
    outputs.mobile.liveUpdates.stop();
    outputs.mobile.restoreFetch();
  }
});

/** `config.mobile.sharedStore`: the App Group (and SharedPreferences name) and the Android widget providers. */
function sharedStoreSettings() {
  const settings = getClientAppConfig().mobile?.sharedStore || {};
  return Object.freeze({
    group: String(settings.group || ""),
    androidWidgets: Object.freeze(Array.isArray(settings.androidWidgets) ? settings.androidWidgets.map(String) : [])
  });
}

const MobileCapacitorRuntimeProvider = defineProvider({
  id: "mobile.capacitor.runtime.client",
  requires: {
    mobile: "client.mobile",
    router: "client.router"
  },
  optional: {
    auth: "client.auth",
    shell: "client.shell"
  },
  provides: {
    mobileRuntime: "client.mobile-runtime",
    shareInbox: "client.mobile-share-in"
  },
  /**
   * @param {object} capabilities
   * @param {import("../types.js").MobileCapability} capabilities.mobile
   * @param {import("../types.js").ClientRouter} capabilities.router
   * @param {{ mobileCallback: import("../types.js").MobileAuthCallbackCompleter, guard: import("../types.js").MobileAuthGuardRuntime }} [capabilities.auth]
   * @param {{ placement: import("../types.js").MobilePlacementRuntime }} [capabilities.shell]
   */
  setup({ auth, mobile, router, shell }) {
    const sharePath = String(getClientAppConfig().mobile?.shareIn?.path || "");
    return {
      // Shares wait here for the app's page (config.mobile.shareIn.path), which takes them with takeShared().
      shareInbox: createShareInbox({ shareIn: mobile.shareIn, router, path: sharePath.startsWith("/") && !sharePath.startsWith("//") ? sharePath : "" }),
      mobileRuntime: createMobileCapacitorRuntime({
        router,
        mobileConfig: getClientAppConfig().mobile || {},
        adapter: mobile.adapter,
        appShell: mobile.appShell,
        placementRuntime: shell?.placement,
        authCallbackCompleter: auth?.mobileCallback,
        authGuardRuntime: auth?.guard,
        appShortcuts: mobile.appShortcuts
      })
    };
  },
  /**
   * @param {unknown} _dependencies
   * @param {{ outputs: { mobileRuntime: import("../types.js").MobileCapacitorRuntime } }} lifecycle
   */
  async boot({ mobile, router }, { outputs }) {
    await outputs.mobileRuntime.initialize();
    // Live updates check in the background; once the first screen is up (the router's first navigation, which waited
    // for the session check), the running bundle has started well.
    void mobile.liveUpdates.start();
    void router.isReady().then(() => mobile.liveUpdates.markReady()).catch((error) => {
      console.warn("Live update ready() failed.", error);
    });
  },
  /**
   * @param {unknown} _dependencies
   * @param {{ outputs: { mobileRuntime: import("../types.js").MobileCapacitorRuntime } }} lifecycle
   */
  shutdown(_dependencies, { outputs }) {
    outputs.shareInbox.stop();
    outputs.mobileRuntime.dispose();
  }
});

export {
  MobileCapacitorClientProvider,
  MobileCapacitorRuntimeProvider,
  installCapacitorAwareGlobalFetch
};
