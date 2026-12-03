import { defineAsyncComponent, h, readonly, ref } from "vue";
import { defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { getClientAppConfig, resolveMobileConfig } from "@jskit-ai/kernel/client";
import { createAppShell } from "../native/appShell.js";
import { CAPACITOR_BRIDGE, nativePlugin } from "../native/pluginInterface.js";
import { createGlobalCapacitorAppAdapter } from "../runtime/globalCapacitorAppAdapter.js";
import { NO_APP_HEADERS, createCapacitorAwareFetch } from "../runtime/apiRequestClient.js";
import { createMobileCapacitorRuntime } from "../runtime/mobileCapacitorRuntime.js";
import { createCapacitorAwareOAuthLaunchClient } from "../runtime/oauthLaunchClient.js";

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
/**
 * The headers every API request from the app carries: its native version and platform, which the server's version
 * floor reads. A web page sends none.
 * @param {import("../types.js").AppShell} appShell
 * @param {import("../types.js").MobileConfig} config
 * @returns {Record<string, string>}
 */
function appVersionHeaders(appShell, config) {
  if (!appShell.native) {
    return NO_APP_HEADERS;
  }
  return {
    "x-jskit-platform": appShell.platform,
    "x-jskit-app-version": appShell.platform === "ios" ? config.ios.version : config.android.versionName
  };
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
  setup({ components }) {
    const adapter = createGlobalCapacitorAppAdapter();
    const appShell = createAppShell();
    const config = resolveMobileConfig(getClientAppConfig());
    const updateRequired = ref(false);
    const restoreFetch = installCapacitorAwareGlobalFetch({
      adapter,
      apiBaseUrl: config.apiBaseUrl,
      appHeaders: appVersionHeaders(appShell, config),
      onUpdateRequired: () => {
        updateRequired.value = true;
      }
    });
    // Not frozen: updateRequired is Vue state, which reactive() and proxyRefs() need extensible.
    const mobile = {
      adapter,
      appShell,
      // A device plugin the app installed, by its native name, for other packages' interfaces; null on the web.
      nativePlugin: (name) => nativePlugin(CAPACITOR_BRIDGE, name),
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
    return { mobile };
  },
  /**
   * @param {unknown} _dependencies
   * @param {{ outputs: { mobile: import("../types.js").MobileCapability } }} lifecycle
   */
  shutdown(_dependencies, { outputs }) {
    outputs.mobile.restoreFetch();
  }
});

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
    mobileRuntime: "client.mobile-runtime"
  },
  /**
   * @param {object} capabilities
   * @param {import("../types.js").MobileCapability} capabilities.mobile
   * @param {import("../types.js").ClientRouter} capabilities.router
   * @param {{ mobileCallback: import("../types.js").MobileAuthCallbackCompleter, guard: import("../types.js").MobileAuthGuardRuntime }} [capabilities.auth]
   * @param {{ placement: import("../types.js").MobilePlacementRuntime }} [capabilities.shell]
   */
  setup({ auth, mobile, router, shell }) {
    return {
      mobileRuntime: createMobileCapacitorRuntime({
        router,
        mobileConfig: getClientAppConfig().mobile || {},
        adapter: mobile.adapter,
        appShell: mobile.appShell,
        placementRuntime: shell?.placement,
        authCallbackCompleter: auth?.mobileCallback,
        authGuardRuntime: auth?.guard
      })
    };
  },
  /**
   * @param {unknown} _dependencies
   * @param {{ outputs: { mobileRuntime: import("../types.js").MobileCapacitorRuntime } }} lifecycle
   */
  async boot(_dependencies, { outputs }) {
    await outputs.mobileRuntime.initialize();
  },
  /**
   * @param {unknown} _dependencies
   * @param {{ outputs: { mobileRuntime: import("../types.js").MobileCapacitorRuntime } }} lifecycle
   */
  shutdown(_dependencies, { outputs }) {
    outputs.mobileRuntime.dispose();
  }
});

export {
  MobileCapacitorClientProvider,
  MobileCapacitorRuntimeProvider,
  installCapacitorAwareGlobalFetch
};
