import { Browser } from "@capacitor/browser";
import { resolveMobileConfig } from "@jskit-ai/kernel/client";
import { registerMobileLaunchRouting } from "./mobileLaunchRouting.js";

/** Opens a web page in the system browser (an in-app browser sheet), out of the app's own screens. */
function openInSystemBrowser(url) {
  return Browser.open({ url });
}

/** The app shortcuts of an app without the plugin: none is ever tapped. */
const NO_SHORTCUTS = Object.freeze({
  onShortcut: () => () => {}
});

/** The placement runtime of an application without a shell: there is no placement context. */
const NO_PLACEMENT_RUNTIME = Object.freeze({
  getContext() {
    return null;
  }
});

/** The callback completer of an application without auth: nothing completes, so the link routes as it came. */
const NO_AUTH_CALLBACK_COMPLETER = Object.freeze({
  async completeFromUrl() {
    return {
      completed: false
    };
  }
});

/** The guard of an application without auth: nothing to wait for, refresh or read. */
const NO_AUTH_GUARD_RUNTIME = Object.freeze({
  async initialize() {
    return null;
  },
  async refresh() {
    return null;
  },
  getState() {
    return {
      oauthDefaultProvider: ""
    };
  }
});

function extractPathname(value = "") {
  const normalizedValue = String(value || "").trim();
  if (!normalizedValue) {
    return "";
  }

  try {
    const parsed = new URL(normalizedValue, "https://jskit.invalid");
    return String(parsed.pathname || "").trim();
  } catch {
    return "";
  }
}

function isAuthCallbackTargetPath(targetPath, mobileConfig) {
  const callbackPath = String(mobileConfig.auth.callbackPath || "").trim();
  if (!callbackPath) {
    return false;
  }

  return extractPathname(targetPath) === callbackPath;
}

/**
 * @param {object} options
 * @param {import("../types.js").ClientRouter} options.router
 * @param {object} options.mobileConfig The application's `config.mobile`.
 * @param {import("../types.js").CapacitorAppAdapter} options.adapter
 * @param {import("../types.js").AppShell} options.appShell The phone around the screens; on the web, its web form.
 * @param {import("../types.js").MobilePlacementRuntime} [options.placementRuntime] Absent without a shell.
 * @param {import("../types.js").MobileAuthCallbackCompleter} [options.authCallbackCompleter] Absent without auth.
 * @param {import("../types.js").MobileAuthGuardRuntime} [options.authGuardRuntime] Absent without auth.
 * @param {import("../types.js").MobileLaunchLogger} [options.logger]
 */
function createMobileCapacitorRuntime({
  router,
  mobileConfig,
  adapter,
  appShell,
  placementRuntime = NO_PLACEMENT_RUNTIME,
  authCallbackCompleter = NO_AUTH_CALLBACK_COMPLETER,
  authGuardRuntime = NO_AUTH_GUARD_RUNTIME,
  logger,
  openInBrowser = openInSystemBrowser,
  appShortcuts = NO_SHORTCUTS
}) {
  const resolvedMobileConfig = resolveMobileConfig({
    mobile: mobileConfig
  });
  /** @type {import("../types.js").MobileLaunchRouting | null} */
  let launchRouting = null;
  let initialized = false;
  let lastAppliedPath = "";
  let authGuardReadyPromise = null;
  let removeBackButtonListener = null;
  let removeActiveListener = null;
  let removeShortcutListener = null;
  let active = true;
  /**
   * Back handlers in the order they were added; the newest (an open dialog's) handles back first.
   * @type {Array<() => unknown>}
   */
  const backHandlers = [];
  /** @type {Set<() => unknown>} */
  const resumeHandlers = new Set();
  /** @type {Set<() => unknown>} */
  const pauseHandlers = new Set();

  async function ensureAuthGuardReady() {
    if (authGuardReadyPromise) {
      return authGuardReadyPromise;
    }

    authGuardReadyPromise = authGuardRuntime.initialize();

    try {
      return await authGuardReadyPromise;
    } catch (error) {
      authGuardReadyPromise = null;
      throw error;
    }
  }

  async function resolveTargetPath({ originalUrl = "", normalizedTargetPath = "" } = {}) {
    if (!isAuthCallbackTargetPath(normalizedTargetPath, resolvedMobileConfig)) {
      return normalizedTargetPath;
    }

    const fallbackReturnTo = String(router.currentRoute.value.fullPath || "/").trim() || "/";
    const authResult = await authCallbackCompleter.completeFromUrl({
      url: originalUrl,
      fallbackReturnTo,
      placementContext: placementRuntime.getContext(),
      defaultProvider: String(authGuardRuntime.getState().oauthDefaultProvider || ""),
      refreshSession: () => authGuardRuntime.refresh()
    });

    if (authResult.completed === true) {
      return authResult.returnTo || fallbackReturnTo;
    }

    return normalizedTargetPath;
  }

  function createLaunchRouting() {
    return registerMobileLaunchRouting({
      router,
      mobileConfig: resolvedMobileConfig,
      getInitialLaunchUrl: () => adapter.getInitialLaunchUrl(),
      subscribeToLaunchUrls: (handler) => adapter.subscribeToLaunchUrls(handler),
      resolveTargetPath,
      logger,
      isKnownPath: (path) => router.resolve(path).matched.length > 0,
      openInBrowser
    });
  }

  function wireBackButtonHandling() {
    removeBackButtonListener = adapter.subscribeToBackButton(async (event) => {
      if (backHandlers.length > 0) {
        await backHandlers.at(-1)();
        return;
      }
      if (event.canGoBack === true) {
        router.back();
        return;
      }

      await adapter.exitApp();
    });
  }

  /**
   * The app leaving the foreground and coming back: pause handlers stop what should not run in the background, resume
   * handlers catch up (a realtime client reconnects, caches refetch) with what changed meanwhile.
   */
  function wireActiveHandling() {
    removeActiveListener = appShell.onActiveChange((nowActive) => {
      if (nowActive === active) {
        return;
      }
      active = nowActive;
      for (const handler of nowActive ? resumeHandlers : pauseHandlers) {
        handler();
      }
    });
  }

  /**
   * Adds a handler that the Android back button and gesture call before going back in history, such as an open
   * dialog's close. The newest handler runs first, alone.
   * @param {() => unknown} handler
   * @returns {() => void} Removes it.
   */
  function onBack(handler) {
    backHandlers.push(handler);
    return () => {
      const index = backHandlers.lastIndexOf(handler);
      if (index >= 0) backHandlers.splice(index, 1);
    };
  }

  /**
   * @param {() => unknown} handler Called each time the app comes back to the foreground.
   * @returns {() => void} Removes it.
   */
  function onResume(handler) {
    resumeHandlers.add(handler);
    return () => resumeHandlers.delete(handler);
  }

  /**
   * @param {() => unknown} handler Called each time the app leaves the foreground.
   * @returns {() => void} Removes it.
   */
  function onPause(handler) {
    pauseHandlers.add(handler);
    return () => pauseHandlers.delete(handler);
  }

  async function initialize() {
    if (initialized) {
      return lastAppliedPath;
    }

    initialized = true;
    await ensureAuthGuardReady();
    launchRouting = createLaunchRouting();
    wireBackButtonHandling();
    wireActiveHandling();
    // A tapped app shortcut opens the page it names.
    removeShortcutListener = appShortcuts.onShortcut(({ path }) => {
      if (path) void router.push(path);
    });
    lastAppliedPath = await launchRouting.initialize();
    // The first screen's route is in place, so the splash screen goes (a no-op on the web).
    await appShell.hideSplash();
    return lastAppliedPath;
  }

  async function applyIncomingUrl(url = "", reason = "manual") {
    if (!launchRouting) {
      await ensureAuthGuardReady();
      launchRouting = createLaunchRouting();
    }

    lastAppliedPath = await launchRouting.applyIncomingUrl(url, reason);
    return lastAppliedPath;
  }

  function dispose() {
    if (launchRouting) {
      launchRouting.dispose();
    }
    if (removeBackButtonListener) {
      removeBackButtonListener();
    }
    if (removeActiveListener) {
      removeActiveListener();
    }
    if (removeShortcutListener) {
      removeShortcutListener();
    }
    removeShortcutListener = null;
    launchRouting = null;
    removeBackButtonListener = null;
    removeActiveListener = null;
    active = true;
    initialized = false;
  }

  function getState() {
    return Object.freeze({
      initialized,
      available: adapter.available === true,
      enabled: resolvedMobileConfig.enabled === true,
      lastAppliedPath
    });
  }

  return Object.freeze({
    initialize,
    applyIncomingUrl,
    dispose,
    getState,
    onBack,
    onResume,
    onPause
  });
}

export { createMobileCapacitorRuntime };
