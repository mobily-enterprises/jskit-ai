import { browserShare, subscribeToPageVisibility } from "../browser.js";
import { WEB_BRIDGE, nativePlugin, pluginNotInstalled } from "./pluginInterface.js";

// The phone around the app's screens: the platform, the app going to the background and back, the keyboard, haptics,
// the share sheet, the splash screen and the system bars' style. On the web each member does the web's thing or
// nothing, so screens never branch on the platform themselves.

// @capawesome/capacitor-app-update's AppUpdateAvailability.UPDATE_AVAILABLE.
const PLAY_UPDATE_AVAILABLE = 2;
// Capacitor's SystemBarsStyle.Dark and SystemBarsStyle.Light.
const DARK_BARS_STYLE = "DARK";
const LIGHT_BARS_STYLE = "LIGHT";

function removeNothing() {}

async function doNothing() {}

/**
 * @param {{ bridge?: import("./pluginInterface.js").CapacitorBridge, systemBars?: { setStyle: (options: { style: string }) => Promise<void> } }} [options]
 *   The bridge loadCapacitorBridge() gives (the web's by default) and its System Bars plugin.
 */
function createAppShell({ bridge = WEB_BRIDGE, systemBars = bridge.systemBars } = {}) {
  const platform = bridge.getPlatform();
  const native = platform !== "web";
  /** @type {import("../types.js").CapacitorListenerPlugin | null} */
  const app = nativePlugin(bridge, "App");
  /** @type {import("../types.js").CapacitorListenerPlugin | null} */
  const keyboard = nativePlugin(bridge, "Keyboard");
  /** @type {{ impact: (options: { style: string }) => Promise<void> } | null} */
  const haptics = nativePlugin(bridge, "Haptics");
  /** @type {{ share: (options: object) => Promise<unknown> } | null} */
  const share = nativePlugin(bridge, "Share");
  /** @type {{ hide: () => Promise<void> } | null} */
  const splashScreen = nativePlugin(bridge, "SplashScreen");
  /** @type {import("../types.js").AppUpdatePlugin | null} */
  const appUpdate = nativePlugin(bridge, "AppUpdate");
  /** @type {{ openUrl: (options: { url: string }) => Promise<unknown> } | null} */
  const appLauncher = nativePlugin(bridge, "AppLauncher");

  // The plugin hands its listener back later, so a subscription removed before then removes it when it arrives.
  function listen(plugin, eventName, onEvent) {
    let removed = false;
    let handle = null;
    Promise.resolve(plugin.addListener(eventName, (event) => {
      if (!removed) onEvent(event);
    })).then((listenerHandle) => {
      handle = listenerHandle;
      if (removed) void handle.remove();
    }).catch(doNothing);
    return () => {
      removed = true;
      if (handle) void handle.remove();
    };
  }

  /**
   * Calls `handler(true)` when the app comes to the foreground and `handler(false)` when it leaves it.
   * @param {(active: boolean) => void} handler
   * @returns {() => void} Removes the subscription.
   */
  function onActiveChange(handler) {
    if (app === null) {
      return subscribeToPageVisibility(handler);
    }
    return listen(app, "appStateChange", (event) => handler(event?.isActive === true));
  }

  /**
   * Calls `handler(height)` when the on-screen keyboard opens (its height in pixels) and `handler(0)` when it closes.
   * @param {(height: number) => void} handler
   */
  function onKeyboard(handler) {
    if (keyboard === null) {
      return removeNothing;
    }
    const removeShow = listen(keyboard, "keyboardWillShow", (event) => handler(Number(event?.keyboardHeight) || 0));
    const removeHide = listen(keyboard, "keyboardWillHide", () => handler(0));
    return () => {
      removeShow();
      removeHide();
    };
  }

  /** @param {"light" | "medium" | "heavy"} [weight] */
  async function haptic(weight = "light") {
    if (haptics !== null) {
      await haptics.impact({ style: weight.toUpperCase() });
    }
  }

  /**
   * Opens the system share sheet. On the web it is the browser's, where there is one.
   * @param {{ title?: string, text?: string, url?: string }} content
   * @returns {Promise<boolean>} Whether a share sheet opened.
   */
  async function shareContent(content) {
    if (share !== null) {
      await share.share(content);
      return true;
    }
    if (native) {
      throw pluginNotInstalled("@capacitor/share");
    }
    return browserShare(content);
  }

  async function hideSplash() {
    if (splashScreen !== null) {
      await splashScreen.hide();
    }
  }

  /**
   * The system bars' text and icons: "light" content for a dark theme, "dark" for a light one.
   * @param {"light" | "dark"} content
   */
  async function setBarsContent(content) {
    if (native) {
      await systemBars.setStyle({ style: content === "light" ? DARK_BARS_STYLE : LIGHT_BARS_STYLE });
    }
  }

  /**
   * Takes the person to this app's update: on Android, Google Play's in-app update when Play offers one, otherwise the
   * store page; on iOS the App Store page. `@capawesome/capacitor-app-update` does it, and without it
   * `@capacitor/app-launcher` opens the store page.
   * @param {{ appStoreId: string, packageName: string }} store The app's numeric App Store id and Android package name.
   */
  async function openStore({ appStoreId, packageName }) {
    if (appUpdate !== null) {
      if (platform === "android") {
        const info = await appUpdate.getAppUpdateInfo();
        if (info.updateAvailability === PLAY_UPDATE_AVAILABLE && info.immediateUpdateAllowed === true) {
          await appUpdate.performImmediateUpdate();
          return;
        }
        await appUpdate.openAppStore({ androidPackageName: packageName });
        return;
      }
      await appUpdate.openAppStore({ appId: appStoreId });
      return;
    }
    if (appLauncher !== null) {
      const url = platform === "ios" ? `itms-apps://apps.apple.com/app/id${appStoreId}` : `market://details?id=${packageName}`;
      await appLauncher.openUrl({ url });
      return;
    }
    throw pluginNotInstalled("@capawesome/capacitor-app-update");
  }

  /** Leaves the app (Android's back at the root); false where an app cannot leave itself. */
  async function exit() {
    if (app === null) {
      return false;
    }
    await app.exitApp();
    return true;
  }

  return Object.freeze({
    platform,
    native,
    onActiveChange,
    onKeyboard,
    haptic,
    share: shareContent,
    hideSplash,
    setBarsContent,
    openStore,
    exit
  });
}

export { createAppShell };
